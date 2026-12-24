package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	// The app server gives up on a create after 30 seconds, so by then it must have an answer.
	answerWithin = 20 * time.Second
	bootWithin   = 90 * time.Second
	// A new sandbox counts as working for this long: the app server first marks it at its first keep-alive.
	workingAfterCreate = 6 * time.Minute
)

// A host owns the sandboxes on the data disk. The database says what exists and in which state; a box adds what lives
// only as long as this process.
type host struct {
	config config
	store  *store
	book   *ruleBook

	mu    sync.Mutex
	boxes map[string]*box
	// Held while a slot is picked and recorded.
	slot sync.Mutex
}

type box struct {
	// Holds a token while a call changes the sandbox, so those run one at a time.
	changing chan struct{}

	// Held while the rules change, so the last ones sent are the last in the book too.
	rules sync.Mutex

	mu sync.Mutex
	// Ends the start that is under way, for a delete that shouldn't wait for it.
	cancelStart context.CancelFunc
	// Counts the VMs that ran here, so what watches one stops with it.
	vms     int
	console *console
}

func openHost(c config) (*host, error) {
	for _, folder := range []string{"sandboxes", "images"} {
		// Each VM's user passes through to its own folder and can't list the others.
		if err := os.MkdirAll(filepath.Join(c.data, folder), 0o711); err != nil {
			return nil, err
		}
	}
	store, err := openStore(filepath.Join(c.data, "host.db"))
	if err != nil {
		return nil, err
	}
	saved, err := store.allRules()
	if err != nil {
		return nil, err
	}
	h := &host{config: c, store: store, book: newRuleBook(saved), boxes: map[string]*box{}}
	if err := h.startProxy(); err != nil {
		return nil, err
	}
	return h, h.recover()
}

func (h *host) startProxy() error {
	authority, err := loadAuthority(filepath.Join(h.config.data, "ca"))
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp4", fmt.Sprintf(":%d", proxyPort))
	if err != nil {
		return err
	}
	x := &proxy{
		book:      h.book,
		authority: authority,
		sandbox:   func(from netip.Addr) (string, error) { return h.store.atSlot(slotOf(from)) },
		target:    originalTarget,
		allowed:   public,
	}
	x.connect = x.dial
	go func() { h.logged("proxy", "", x.serve(listener, nil)) }()
	return nil
}

// recover settles what a restart of the service or the server interrupted.
func (h *host) recover() error {
	records, err := h.store.all()
	if err != nil {
		return err
	}
	for _, r := range records {
		p := h.config.place(r.slot)
		ended, err := p.unitEnded(context.Background())
		if err != nil {
			return err
		}
		switch {
		case r.state == deleting:
			go func() { h.logged("delete", r.id, h.finishDelete(h.box(r.id), r)) }()
		case r.state == running && !ended:
			h.watch(r)
		case r.state == creating || r.state == starting:
			// Nobody was told that it was ready, so it starts over.
			b := h.box(r.id)
			b.changing <- struct{}{}
			go func() {
				defer b.release()
				if r.state == creating {
					h.logged("create again", r.id, h.build(b, r))
				} else {
					h.logged("start again", r.id, h.restart(b, r))
				}
			}()
		case ended:
			if err := h.store.setState(r.id, stopped); err != nil {
				return err
			}
		}
	}
	return nil
}

func (h *host) logged(what, id string, err error) {
	if err != nil {
		slog.Error(what+" failed", "sandbox", id, "error", err)
	} else {
		slog.Info(what+" done", "sandbox", id)
	}
}

func (h *host) box(id string) *box {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.boxes[id] == nil {
		h.boxes[id] = &box{changing: make(chan struct{}, 1), console: &console{}}
	}
	return h.boxes[id]
}

func (b *box) acquire(ctx context.Context) error {
	select {
	case b.changing <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (b *box) release() { <-b.changing }

// visible is the sandbox as callers may see it: one being deleted is gone, and one being made is starting.
func (h *host) visible(id string) (record, error) {
	r, err := h.store.get(id)
	if err != nil {
		return r, err
	}
	switch r.state {
	case deleting:
		return r, errDeleted
	case creating:
		r.state = starting
	}
	return r, nil
}

// create makes the sandbox, or finds the one an earlier call with this ID made. It answers when the sandbox is ready,
// or with `starting` when that takes long. A caller that goes away changes nothing.
func (h *host) create(ctx context.Context, id, installation string) (state, error) {
	b := h.box(id)
	waiting, cancel := context.WithTimeout(ctx, answerWithin)
	defer cancel()

	if err := b.acquire(waiting); err != nil {
		r, err := h.visible(id)
		return r.state, err
	}
	r, err := h.visible(id)
	if !errors.Is(err, errGone) {
		b.release()
		return r.state, err
	}
	if r, err = h.reserve(id, installation); err != nil {
		b.release()
		return "", err
	}

	built := make(chan error, 1)
	go func() {
		defer b.release()
		err := h.build(b, r)
		h.logged("create", id, err)
		built <- err
	}()
	select {
	case err := <-built:
		if err != nil {
			return "", errors.Join(errFailed, err)
		}
		return running, nil
	case <-waiting.Done():
		return starting, nil
	}
}

func (h *host) reserve(id, installation string) (record, error) {
	h.slot.Lock()
	defer h.slot.Unlock()
	return h.store.insert(id, installation, time.Now(), workingAfterCreate)
}

// build makes the files of a new sandbox and starts it. One that can't be made leaves nothing behind.
func (h *host) build(b *box, r record) error {
	p := h.config.place(r.slot)
	err := h.makeFiles(p)
	if err == nil {
		err = h.start(b, r)
	}
	if err == nil {
		return nil
	}
	if undo := h.discard(p); undo != nil {
		// The record stays, so its slot isn't given to another sandbox while something of this one is left.
		return errors.Join(err, undo, h.store.setState(r.id, deleting))
	}
	return errors.Join(err, h.store.remove(r.id))
}

func (h *host) makeFiles(p place) error {
	image, err := filepath.EvalSymlinks(filepath.Join(h.config.data, "images", "current"))
	if err != nil {
		return err
	}
	if err := os.RemoveAll(p.dir); err != nil {
		return err
	}
	if err := os.Mkdir(p.dir, 0o700); err != nil {
		return err
	}
	if err := os.Chown(p.dir, p.uid, p.uid); err != nil {
		return err
	}
	// The kernel is copied too: a memory image needs the one it was running, also after a new image is installed.
	return errors.Join(
		clone(filepath.Join(image, "disk.ext4"), p.disk(), p.uid),
		clone(filepath.Join(image, "vmlinuz"), p.kernel(), p.uid),
	)
}

// start boots the sandbox from its disk. The caller holds the box.
func (h *host) start(b *box, r record) error {
	ctx, cancel := context.WithTimeout(context.Background(), bootWithin)
	defer cancel()
	b.mu.Lock()
	b.cancelStart = cancel
	b.mu.Unlock()

	p := h.config.place(r.slot)
	began := time.Now()
	// A delete that came before the line above found nothing to cancel.
	if now, err := h.store.get(r.id); err != nil || now.state == deleting {
		return errors.Join(errDeleted, err)
	}
	if err := h.launch(ctx, p); err != nil {
		return err
	}
	if err := p.vmm(ctx, "vm.create", h.config.vmConfig(p)); err != nil {
		return err
	}
	if err := p.vmm(ctx, "vm.boot", nil); err != nil {
		return err
	}
	b.console.clear()
	h.watch(r)
	if err := p.waitForGuest(ctx); err != nil {
		return fmt.Errorf("%w; its console ends with: %q", err, b.console.tail(1000))
	}
	slog.Info("booted", "sandbox", r.id, "ms", time.Since(began).Milliseconds())
	return h.store.setState(r.id, running)
}

// launch starts an empty VM process on a place where none is left.
func (h *host) launch(ctx context.Context, p place) error {
	if err := checkFirewall(ctx); err != nil {
		return err
	}
	if err := p.stopUnit(ctx); err != nil {
		return err
	}
	// Cloud Hypervisor leaves its sockets behind when it is killed, and won't start over them.
	for _, socket := range []string{p.api(), p.vsock(), p.serial()} {
		if err := os.Remove(socket); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if err := p.makeTap(ctx); err != nil {
		return err
	}
	if err := p.startUnit(ctx); err != nil {
		return err
	}
	return p.waitForVMM(ctx)
}

// discard removes everything a sandbox has on this server.
func (h *host) discard(p place) error {
	ctx := context.Background()
	if err := p.stopUnit(ctx); err != nil {
		return err
	}
	return errors.Join(p.removeTap(ctx), os.RemoveAll(p.dir))
}

// resume makes sure the sandbox runs, and marks it working for a while.
func (h *host) resume(ctx context.Context, id string, working time.Duration) (state, error) {
	b := h.box(id)
	waiting, cancel := context.WithTimeout(ctx, answerWithin)
	defer cancel()

	r, err := h.visible(id)
	if err != nil {
		return "", err
	}
	now := time.Now()
	if err := h.store.setWorking(id, now, now.Add(working)); err != nil || r.state == running {
		return r.state, err
	}
	if err := b.acquire(waiting); err != nil {
		r, err := h.visible(id)
		return r.state, err
	}
	if r, err = h.visible(id); err != nil || r.state != stopped {
		b.release()
		return r.state, err
	}

	started := make(chan error, 1)
	go func() {
		defer b.release()
		err := h.restart(b, r)
		h.logged("start", id, err)
		started <- err
	}()
	select {
	case err := <-started:
		if err != nil {
			return "", errors.Join(errFailed, err)
		}
		return running, nil
	case <-waiting.Done():
		return starting, nil
	}
}

// restart starts a sandbox that has files. They are somebody's work, so a start that fails leaves them for another try.
func (h *host) restart(b *box, r record) error {
	if err := h.store.setState(r.id, starting); err != nil {
		return err
	}
	if err := h.start(b, r); err != nil {
		return errors.Join(err, h.config.place(r.slot).stopUnit(context.Background()), h.store.setState(r.id, stopped))
	}
	return nil
}

func (h *host) renew(id string, idle time.Duration) (state, error) {
	r, err := h.visible(id)
	if err != nil {
		return "", err
	}
	if r.state == stopped {
		return "", errPaused
	}
	now := time.Now()
	return r.state, h.store.setAwake(id, now, now.Add(idle))
}

// delete removes a sandbox for good, and remembers its ID. It goes on when the caller goes away.
func (h *host) delete(ctx context.Context, id string) error {
	r, err := h.store.get(id)
	if errors.Is(err, errGone) || errors.Is(err, errDeleted) {
		return h.store.markDeleted(id, time.Now())
	}
	if err != nil {
		return err
	}
	if err := h.store.markDeleted(id, time.Now()); err != nil {
		return err
	}
	if err := h.store.setState(id, deleting); err != nil {
		return err
	}

	b := h.box(id)
	b.mu.Lock()
	if b.cancelStart != nil {
		b.cancelStart()
	}
	b.mu.Unlock()

	done := make(chan error, 1)
	go func() {
		err := h.finishDelete(b, r)
		h.logged("delete", id, err)
		done <- err
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (h *host) finishDelete(b *box, r record) error {
	b.changing <- struct{}{}
	defer b.release()
	// Another delete, or a create that was cut short, may have finished it.
	if now, err := h.store.get(r.id); err != nil || now.state != deleting {
		return nil
	}
	h.book.drop(r.id, true)
	if err := h.discard(h.config.place(r.slot)); err != nil {
		return err
	}
	return h.store.remove(r.id)
}

// setRules makes these the sandbox's rules, awake or not. They are on disk before they count.
func (h *host) setRules(id string, next rules) error {
	b := h.box(id)
	b.rules.Lock()
	defer b.rules.Unlock()
	if _, err := h.visible(id); err != nil {
		return err
	}
	if err := h.store.setRules(id, next); err != nil {
		return err
	}
	h.book.replace(id, next)
	return nil
}

// awake is the place of a sandbox that takes calls now.
func (h *host) awake(id string) (place, error) {
	r, err := h.visible(id)
	if err != nil {
		return place{}, err
	}
	if r.state != running {
		return place{}, errPaused
	}
	return h.config.place(r.slot), nil
}
