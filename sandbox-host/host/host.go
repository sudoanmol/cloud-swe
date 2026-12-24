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
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// The app server gives up on a create after 30 seconds, so by then it must have an answer.
	answerWithin = 20 * time.Second
	startWithin  = 2 * time.Minute
	// A new sandbox counts as working for this long: the app server first marks it at its first keep-alive.
	workingAfterCreate = 6 * time.Minute
	// How long a sandbox stays awake after its work, until the app server says otherwise.
	idleTime = time.Hour
)

// A host owns the sandboxes on the data disk. The database says what exists and in which state; a box adds what lives
// only as long as this process.
type host struct {
	config config
	store  *store
	book   *ruleBook

	// The kernel this server runs, which memory images depend on.
	kernel string

	mu    sync.Mutex
	boxes map[string]*box

	// Held while one decision about memory is made and recorded, and while a slot is picked.
	deciding sync.Mutex
	// When caches were last cleared for want of memory. Guarded by deciding.
	cleared time.Time
	// This server shuts down.
	closing atomic.Bool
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
	// The calls under way in the VM, but for those that last. A sleep waits until there are none.
	calls int
	// Closed when the sleep that is under way has ended, either way. Nil without one.
	settled chan struct{}
	// What tend saw last, and when it may try again after a sleep that failed.
	working       bool
	noSleepBefore time.Time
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
	kernel, err := os.ReadFile("/proc/sys/kernel/osrelease")
	if err != nil {
		return nil, err
	}
	h := &host{
		config: c, store: store, book: newRuleBook(saved), boxes: map[string]*box{}, kernel: strings.TrimSpace(string(kernel)),
	}
	if err := h.startProxy(); err != nil {
		return nil, err
	}
	if err := h.recover(); err != nil {
		return nil, err
	}
	go h.tend()
	return h, nil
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
// or with `starting` when that takes long.
func (h *host) create(ctx context.Context, id, installation string) (state, error) {
	b := h.box(id)
	waiting, cancel := context.WithTimeout(ctx, answerWithin)
	defer cancel()

	if err := b.acquire(waiting); err != nil {
		r, err := h.visible(id)
		return r.state, err
	}
	if r, err := h.visible(id); !errors.Is(err, errGone) {
		b.release()
		return r.state, err
	}
	return h.begin(waiting, b, "create "+id, func(o *offer) error {
		var r record
		err := h.admit(o, 0, func() (err error) {
			r, err = h.store.insert(id, installation, time.Now(), workingAfterCreate, idleTime)
			return err
		})
		if err != nil {
			return err
		}
		return h.build(b, r)
	})
}

// begin runs a start to its end, whoever still waits for it, and then lets go of the box. A caller that leaves before
// there was room takes the start back.
func (h *host) begin(waiting context.Context, b *box, what string, run func(*offer) error) (state, error) {
	var o offer
	done := make(chan error, 1)
	go func() {
		defer b.release()
		err := run(&o)
		h.logged(what, "", err)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			return "", errors.Join(err, errFailed)
		}
		return running, nil
	case <-waiting.Done():
		if o.take() {
			return "", errNoMemory
		}
		return starting, nil
	}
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

// start continues the sandbox from the image its record says it uses, or else boots it from its disk. The caller holds
// the box.
func (h *host) start(b *box, r record) error {
	ctx, cancel := context.WithTimeout(context.Background(), startWithin)
	defer cancel()
	b.mu.Lock()
	b.cancelStart = cancel
	b.mu.Unlock()

	p := h.config.place(r.slot)
	began := time.Now()
	at("wake: recorded")
	// A delete that came before the line above found nothing to cancel.
	if now, err := h.store.get(r.id); err != nil || now.state == deleting {
		return errors.Join(errDeleted, err)
	}
	if r.usedImage != 0 {
		err := h.wake(ctx, p, r)
		if err == nil {
			at("wake: answered")
			slog.Info("awake", "sandbox", r.id, "ms", time.Since(began).Milliseconds())
			return errors.Join(p.tidy(r.usedImage), h.store.setState(r.id, running))
		}
		// Its files are whole. What its programs held in memory is lost.
		slog.Error("no wake, so it boots", "sandbox", r.id, "error", err)
		if ctx.Err() != nil {
			return err
		}
	}
	if err := h.store.setBooted(r.id); err != nil {
		return err
	}
	if err := h.boot(ctx, b, p, r); err != nil {
		return err
	}
	slog.Info("booted", "sandbox", r.id, "ms", time.Since(began).Milliseconds())
	return errors.Join(p.tidy(), h.store.setState(r.id, running))
}

func (h *host) boot(ctx context.Context, b *box, p place, r record) error {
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
	return nil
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

	if _, err := h.visible(id); err != nil {
		return "", err
	}
	now := time.Now()
	r, err := h.store.setWorking(id, now, now.Add(working))
	if err != nil {
		return "", err
	}
	if r.state == running && b.settle(waiting) {
		// Marked in time, a sleep that was under way has given up.
		if r, err = h.visible(id); err != nil || r.state == running {
			return r.state, err
		}
	}
	if err := b.acquire(waiting); err != nil {
		r, err := h.visible(id)
		return r.state, err
	}
	if r, err = h.visible(id); err != nil || r.state != stopped {
		b.release()
		return r.state, err
	}
	return h.begin(waiting, b, "start "+id, func(o *offer) error {
		held := r.held
		if r.nextImage == 0 {
			held = 0
		}
		err := h.admit(o, held, func() (err error) {
			r, err = h.store.setStarting(id, time.Now())
			return err
		})
		if err != nil {
			return err
		}
		return h.restart(b, r)
	})
}

// settle waits for the end of a sleep that is under way, and says false when it doesn't come in time.
func (b *box) settle(ctx context.Context) bool {
	b.mu.Lock()
	settled := b.settled
	b.mu.Unlock()
	if settled == nil {
		return true
	}
	select {
	case <-settled:
		return true
	case <-ctx.Done():
		return false
	}
}

// restart starts a sandbox that has files and is recorded as starting. They are somebody's work, so a start that fails
// leaves them for another try.
func (h *host) restart(b *box, r record) error {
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
	return r.state, h.store.setIdle(id, time.Now(), idle)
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
	return h.erase(r)
}

// erase removes what a deleted sandbox has, and then its record.
func (h *host) erase(r record) error {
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

// use is the place of a sandbox that takes calls now. It doesn't go to sleep until the returned function has run.
func (h *host) use(id string) (place, func(), error) {
	b := h.box(id)
	b.mu.Lock()
	defer b.mu.Unlock()
	r, err := h.visible(id)
	if err != nil {
		return place{}, nil, err
	}
	if r.state != running || b.settled != nil {
		return place{}, nil, errPaused
	}
	b.calls++
	return h.config.place(r.slot), sync.OnceFunc(func() {
		b.mu.Lock()
		b.calls--
		b.mu.Unlock()
	}), nil
}
