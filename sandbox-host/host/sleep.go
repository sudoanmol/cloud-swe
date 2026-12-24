package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// specs/SandboxHost.tla is the model of this file. Read it before changing the order of anything here.

// Why a sandbox goes to sleep, which decides what must still hold when that is recorded.
type reason string

const (
	// It isn't working, and its idle time is over.
	forIdle reason = "idle"
	// It isn't working, and another one needs its memory.
	forRoom reason = "room"
	// The app server said so, or this server shuts down.
	asked reason = "asked"
)

const (
	// An image can be as large as the memory. This much disk stays free beside it.
	diskReserve = 20 << 30
	// An image can be 8 GB, and others may be writing to the same disk.
	saveWithin = 3 * time.Minute
)

func (r record) maySleep(because reason, now time.Time) bool {
	return r.state == running && (because == asked || !r.working(now) && (because == forRoom || !now.Before(r.awakeUntil)))
}

// quiet keeps calls out of the sandbox until the function it returns has run. It says false when one is under way.
func (b *box) quiet() (func(), bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.calls > 0 {
		return nil, false
	}
	settled := make(chan struct{})
	b.settled = settled
	return func() {
		b.mu.Lock()
		b.settled = nil
		b.mu.Unlock()
		close(settled)
	}, true
}

// sleep saves the memory of a running sandbox and ends its VM. When it fails, the sandbox is awake as before. The caller
// holds the box.
func (h *host) sleep(b *box, id string, because reason) error {
	end, ok := b.quiet()
	if !ok {
		return errBusy
	}
	defer end()
	// Read only now: a resume marks the sandbox first and looks for a sleep second, so one of the two sees the other.
	r, err := h.store.get(id)
	if err != nil {
		return err
	}
	if !r.maySleep(because, time.Now()) {
		return errBusy
	}
	// All that are being written now may still need theirs.
	defer h.saving.Add(-1)
	if err := h.checkDisk(h.saving.Add(1) * h.config.memoryMB << 20); err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), saveWithin)
	defer cancel()
	p, began := h.config.place(r.slot), time.Now()
	// What it holds now it may soon hold again after it wakes. If it can't say, that could be all of its memory.
	held := h.config.memoryMB << 20
	if synced, err := p.ask(ctx, 30*time.Second, guestCall{Op: "sync"}, nil); err != nil {
		slog.Warn("no sync before sleep", "sandbox", id, "error", err)
		if because == forIdle {
			// Its image would hold writes that its disk lacks, and be the only one that has them. It can try again later.
			return err
		}
	} else {
		// The agent is root there, so it can say anything.
		held = min(max(synced.Use, 0), held)
	}
	number, err := h.store.newImage(id)
	if err != nil {
		return err
	}
	at("sleep: numbered")
	if err := p.save(ctx, number, r.usedImage == 0); err != nil {
		return errors.Join(err, h.thaw(p, r))
	}

	at("sleep: flushed")
	asleep, err := h.store.setAsleep(id, number, h.kernel, held, because, time.Now())
	if err != nil {
		// Only the database can say whether it was recorded.
		now, unknown := h.store.get(id)
		if unknown != nil {
			// Going on might continue the same memory twice.
			h.lost(id, errors.Join(err, unknown))
		}
		asleep = now.state == stopped && now.nextImage == number
	}
	if !asleep {
		return errors.Join(errBusy, err, h.thaw(p, r))
	}
	at("sleep: recorded")
	slog.Info("asleep", "sandbox", id, "because", because, "ms", time.Since(began).Milliseconds(), "heldMB", held>>20)
	h.book.drop(id, false)
	if h.closing.Load() {
		// systemd ends the VM next, and waits for us: asking it to would never return.
		return nil
	}
	if err := p.stopUnit(context.Background()); err != nil {
		return err
	}
	at("sleep: ended")
	prefetch(p.memory(number))
	return p.tidy(number)
}

func (p place) memory(image int) string { return filepath.Join(p.image(image), "memory-ranges") }

// save freezes the VM and writes its memory to disk.
func (p place) save(ctx context.Context, number int, booted bool) error {
	image := p.image(number)
	if err := os.Mkdir(image, 0o700); err != nil {
		return err
	}
	if err := os.Lchown(image, p.uid, p.uid); err != nil {
		return err
	}
	if err := p.vmm(ctx, "vm.pause", nil); err != nil {
		return err
	}
	at("sleep: frozen")
	if err := p.vmm(ctx, "vm.snapshot", object{"destination_url": "file://" + image}); err != nil {
		return err
	}
	at("sleep: written")
	if booted {
		if err := p.wakePrivate(number); err != nil {
			return err
		}
	}
	files, err := os.ReadDir(image)
	if err != nil {
		return err
	}
	for _, file := range files {
		err = errors.Join(err, flush(filepath.Join(image, file.Name())))
	}
	return errors.Join(err, flush(image), flush(p.disk()), flush(p.dir))
}

// wakePrivate has a VM that booted with shared memory (vmConfig) continue with private memory. Only that can be read from
// the image bit by bit, and be saved again by writing what changed. The VM's process still runs and could put links in its
// folder, so the file is reached only from there.
func (p place) wakePrivate(image int) error {
	folder, err := os.OpenRoot(p.dir)
	if err != nil {
		return err
	}
	defer folder.Close()
	path := filepath.Join(filepath.Base(p.image(image)), "config.json")
	file, err := folder.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	var config map[string]json.RawMessage
	var memory object
	if err := json.NewDecoder(io.LimitReader(file, 1<<20)).Decode(&config); err != nil {
		return err
	}
	if err := json.Unmarshal(config["memory"], &memory); err != nil {
		return err
	}
	if memory == nil {
		return errors.New("the image doesn't describe its memory")
	}
	memory["shared"] = false
	if config["memory"], err = json.Marshal(memory); err != nil {
		return err
	}
	changed, err := json.Marshal(config)
	if err != nil {
		return err
	}
	if err := folder.Remove(path); err != nil {
		return err
	}
	next, err := folder.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = next.Write(changed)
	return errors.Join(err, next.Chown(p.uid, p.uid), next.Close())
}

// flush puts a file or folder on the disk. The VM's process could have put a link in its folder, so none is followed.
func flush(path string) error {
	file, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	return errors.Join(file.Sync(), file.Close())
}

// prefetch asks for a file to be read into memory that nobody else needs, so the next wake finds it there.
func prefetch(path string) {
	file, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return
	}
	defer file.Close()
	_ = unix.Fadvise(int(file.Fd()), 0, 0, unix.FADV_WILLNEED)
}

// thaw lets a VM go on that was to sleep. One that can't is ended: then its programs are gone and its files are not.
func (h *host) thaw(p place, r record) error {
	// Its process answers one call at a time, so this waits behind a save that was given up.
	ctx, cancel := context.WithTimeout(context.Background(), saveWithin)
	defer cancel()
	err := p.goOn(ctx)
	if err == nil {
		return p.tidy(r.usedImage)
	}
	h.book.drop(r.id, false)
	if stop := p.stopUnit(context.Background()); stop != nil {
		return errors.Join(err, stop)
	}
	return errors.Join(err, h.store.setState(r.id, stopped), p.tidy())
}

// goOn makes sure that a VM which has memory runs, whoever froze it, and gives it the time.
func (p place) goOn(ctx context.Context) error {
	state, err := p.vmState(ctx)
	if err != nil {
		return err
	}
	switch state {
	case "Paused":
		if err := p.vmm(ctx, "vm.resume", nil); err != nil {
			return err
		}
	case "Running":
		// It also says so after a pause that failed halfway because the disk was too slow, with its processors stopped. Only
		// a pause that succeeds and then a resume start those again.
		soon, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := p.waitForGuest(soon)
		cancel()
		if err == nil {
			return nil
		}
		for err = p.vmm(ctx, "vm.pause", nil); err != nil; err = p.vmm(ctx, "vm.pause", nil) {
			slog.Warn("a VM is stuck in a pause", "unit", p.unit(), "error", err)
			select {
			case <-ctx.Done():
				return err
			case <-time.After(time.Second):
			}
		}
		if err := p.vmm(ctx, "vm.resume", nil); err != nil {
			return err
		}
	default:
		return fmt.Errorf("the VM is %q", state)
	}
	at("wake: going on")
	return p.waitForGuest(ctx)
}

// wake continues a sandbox from the image its record says it uses.
func (h *host) wake(ctx context.Context, p place, r record) error {
	if r.imageKernel != h.kernel {
		return errors.New("its image is of another kernel of this server")
	}
	ctx, cancel := context.WithTimeout(ctx, startWithin/2)
	defer cancel()
	prefetch(p.memory(r.usedImage))
	if err := h.launch(ctx, p); err != nil {
		return err
	}
	at("wake: launched")
	restore := object{"source_url": "file://" + p.image(r.usedImage), "memory_restore_mode": "CopyOnWrite", "resume": false}
	if err := p.vmm(ctx, "vm.restore", restore); err != nil {
		return err
	}
	at("wake: restored")
	h.watch(r)
	return p.goOn(ctx)
}

// tidy deletes every memory image but these.
func (p place) tidy(keep ...int) error {
	entries, err := os.ReadDir(p.dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		path := filepath.Join(p.dir, entry.Name())
		if strings.HasPrefix(entry.Name(), imagePrefix) && !slices.ContainsFunc(keep, func(n int) bool { return p.image(n) == path }) {
			err = errors.Join(err, remove(path))
		}
	}
	return err
}

// pause puts a sandbox to sleep now, also while it works.
func (h *host) pause(ctx context.Context, id string) error {
	b := h.box(id)
	if err := b.acquire(ctx); err != nil {
		return err
	}
	defer b.release()
	r, err := h.visible(id)
	if err != nil || r.state == stopped {
		return err
	}
	return h.sleep(b, id, asked)
}

// sleepNow puts a sandbox to sleep unless somebody else holds it: nobody waits for a box while others wait for them.
func (h *host) sleepNow(id string, because reason) error {
	b := h.box(id)
	select {
	case b.changing <- struct{}{}:
	default:
		return errBusy
	}
	defer b.release()
	return h.sleep(b, id, because)
}

// close is for the end of this process. After it no start begins, and those under way have ended: a wake that is cut short
// has used its image for nothing.
func (h *host) close() {
	h.closing.Store(true)
	// Whoever recorded a start before that has let go of this, and whoever takes it later refuses.
	h.deciding.Lock()
	h.deciding.Unlock()
	records, err := h.store.all()
	if err != nil {
		slog.Error("the end", "error", err)
		return
	}
	for _, r := range records {
		if r.state == creating || r.state == starting {
			b := h.box(r.id)
			b.changing <- struct{}{}
			b.release()
		}
	}
}

// sleepAll is for a shutdown of the server, after close: systemd ends the VMs next.
func (h *host) sleepAll() {
	records, err := h.store.all()
	if err != nil {
		slog.Error("shutdown", "error", err)
		return
	}
	for _, r := range records {
		if r.state == running {
			h.logged("sleep before shutdown", r.id, h.sleepLast(r.id))
		}
	}
}

func (h *host) sleepLast(id string) error {
	b := h.box(id)
	b.changing <- struct{}{}
	defer b.release()
	var r record
	var err error
	// The calls that were cut off end within moments.
	for range 60 {
		var gone error
		if r, gone = h.visible(id); gone != nil || r.state != running {
			return nil
		}
		if err = h.sleep(b, id, asked); !errors.Is(err, errBusy) {
			break
		}
		time.Sleep(500 * time.Millisecond)
	}
	if err != nil {
		// Its programs end with the server. What they wrote doesn't have to.
		_, lost := h.config.place(r.slot).ask(context.Background(), time.Minute, guestCall{Op: "sync"}, nil)
		return errors.Join(err, lost)
	}
	return nil
}
