package main

import (
	"context"
	"encoding/json"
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
	startWithin  = 3 * time.Minute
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
	// This process ends soon.
	closing atomic.Bool
	// The images being written now.
	saving atomic.Int64
	// Holds a token while an idle sandbox is falling asleep. The next one waits, because a sleep keeps the disk busy.
	idling chan struct{}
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
	// Why it began.
	because reason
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
	records, err := store.all()
	if err != nil {
		return nil, err
	}
	for _, r := range records {
		chats.Store(r.id, r.chat)
	}
	saved, err := store.allRules()
	if err != nil {
		return nil, err
	}
	if err := c.limitDisk(); err != nil {
		return nil, err
	}
	kernel, err := os.ReadFile("/proc/sys/kernel/osrelease")
	if err != nil {
		return nil, err
	}
	h := &host{
		config: c, store: store, book: newRuleBook(saved), boxes: map[string]*box{}, kernel: strings.TrimSpace(string(kernel)),
		idling: make(chan struct{}, 1),
	}
	if err := h.startProxy(); err != nil {
		return nil, err
	}
	if err := h.recover(); err != nil {
		return nil, err
	}
	go h.tend()
	go h.measure()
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
		// A VM is near, so little is under way.
		window:  256 << 10,
		sandbox: func(from netip.Addr) (string, error) { return h.store.atSlot(slotOf(from)) },
		target:  originalTarget,
		allowed: public,
	}
	x.connect = x.dial
	go func() { h.logged("proxy", "", x.serve(listener, nil)) }()
	return nil
}

// lost ends this process when the database can't be told what happened. A new one looks at everything again.
func (h *host) lost(id string, err error) {
	slog.Error("the database is lost", "sandbox", id, "error", err)
	os.Exit(1)
}

func (h *host) logged(what, id string, err error) {
	switch {
	case err == nil:
		slog.Info(what+" done", "sandbox", id)
	case errors.Is(err, errNoMemory) || errors.Is(err, errBusy):
		slog.Info(what+" can't be done now", "sandbox", id, "reason", err)
	default:
		slog.Error(what+" failed", "sandbox", id, "error", err)
	}
	// Not before that line, which names the chat too.
	if _, err := h.store.get(id); errors.Is(err, errDeleted) {
		chats.Delete(id)
	}
}

func (h *host) box(id string) *box {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.boxes[id] == nil {
		h.boxes[id] = &box{changing: make(chan struct{}, 1), console: &console{sandbox: id}}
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

// tryAcquire is acquire without the wait. It says false when somebody else has the box.
func (b *box) tryAcquire() bool {
	select {
	case b.changing <- struct{}{}:
		return true
	default:
		return false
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

// inspect is the state for callers. A sandbox that falls asleep takes no calls, so it is stopped already, and the resume
// that a caller answers with ends the sleep. One that works is starting: its sleep gives up by itself in a moment, unless
// somebody asked for it.
func (h *host) inspect(id string) (state, error) {
	b := h.box(id)
	b.mu.Lock()
	settling, because := b.settled != nil, b.because
	b.mu.Unlock()
	r, err := h.visible(id)
	if settling && r.state == running {
		if r.working(time.Now()) && because != asked {
			return starting, err
		}
		return stopped, err
	}
	return r.state, err
}

// taken is the answer to a call that could not begin its start, because an earlier one still has the box. When that one
// waits for room, there is no more for this one.
func (h *host) taken(id string) (state, error) {
	r, err := h.visible(id)
	if errors.Is(err, errGone) || err == nil && r.state == stopped {
		return "", errNoMemory
	}
	if err != nil {
		return "", err
	}
	return h.inspect(id)
}

// create makes the sandbox, or finds the one an earlier call with this ID made. It answers when the sandbox is ready,
// or with `starting` when that takes long.
func (h *host) create(ctx context.Context, id string, of owner) (state, error) {
	return h.make(ctx, id, of, nil)
}

// make is create, from the image or, with a source, from the disk of another sandbox.
func (h *host) make(ctx context.Context, id string, of owner, from *source) (state, error) {
	b := h.box(id)
	waiting, cancel := context.WithTimeout(ctx, answerWithin)
	defer cancel()

	if err := b.acquire(waiting); err != nil {
		return h.taken(id)
	}
	if r, err := h.visible(id); !errors.Is(err, errGone) {
		b.release()
		return r.state, err
	}
	chats.Store(id, of.chat)
	if err := h.checkDisk(0); err != nil {
		b.release()
		return "", err
	}
	// Held before it waits for room, so that nobody puts the source to sleep to make some.
	if err := from.hold(waiting); err != nil {
		b.release()
		return "", err
	}
	return h.begin(waiting, b, "create", id, func(o *offer) error {
		defer from.release()
		var r record
		err := h.admit(o, id, 0, func() (err error) {
			r, err = h.store.insert(id, of, time.Now(), workingAfterCreate, idleTime)
			return err
		})
		if err != nil {
			return err
		}
		return h.build(b, r, from)
	})
}

// begin runs a start to its end, whoever still waits for it, and then lets go of the box. A caller that leaves before
// there was room takes the start back.
func (h *host) begin(waiting context.Context, b *box, what, id string, run func(*offer) error) (state, error) {
	var o offer
	done := make(chan error, 1)
	go func() {
		defer b.release()
		err := run(&o)
		h.logged(what, id, err)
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
func (h *host) build(b *box, r record, from *source) error {
	p := h.config.place(r.slot)
	err := h.makeFiles(p, from)
	// The sandbox it was made from may go to sleep.
	from.release()
	if err == nil {
		// Its files are whole, and no VM has run on them yet. After a crash from here on it boots.
		err = h.store.setState(r.id, starting)
	}
	if err == nil {
		err = h.start(b, r)
	}
	if err == nil {
		return nil
	}
	return errors.Join(err, h.undo(b, r))
}

// undo takes back a sandbox that nobody was told is ready.
func (h *host) undo(b *box, r record) error {
	if undo := h.takeAway(b, r); undo != nil {
		// The record stays, so its slot isn't given to another sandbox while something of this one is left.
		return errors.Join(undo, h.store.setState(r.id, deleting))
	}
	return nil
}

func (h *host) makeFiles(p place, from *source) error {
	if err := os.RemoveAll(p.dir); err != nil {
		return err
	}
	if err := os.Mkdir(p.dir, 0o700); err != nil {
		return err
	}
	if err := os.Chown(p.dir, p.uid, p.uid); err != nil {
		return err
	}
	if from != nil {
		if err := from.clone(p); err != nil {
			return err
		}
	} else {
		image, err := filepath.EvalSymlinks(filepath.Join(h.config.data, "images", "current"))
		if err != nil {
			return err
		}
		// The kernel too: the disk holds its modules, and a memory image needs it also after a new image is installed.
		err = errors.Join(
			clone(filepath.Join(image, "disk.ext4"), p.disk(), p.uid),
			clone(filepath.Join(image, "vmlinuz"), p.kernel(), p.uid),
		)
		if err != nil {
			return err
		}
	}
	return errors.Join(p.flush(p.disk()), p.flush(p.kernel()), p.flush(p.dir))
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
			return h.started(p, r, r.usedImage)
		}
		// Its files are whole. What its programs held in memory is lost.
		slog.Error("no wake, so it boots", "sandbox", r.id, "error", err)
		if ctx.Err() != nil {
			return err
		}
	}
	vm, err := json.Marshal(h.config.vmConfig(p, r.id))
	if err != nil {
		return err
	}
	// A VM that didn't go on may still read its image, which nothing keeps once the record says that none is used.
	if err := p.stopUnit(ctx); err != nil {
		return err
	}
	if err := h.store.setBooted(r.id, string(vm)); err != nil {
		return err
	}
	at("boot: recorded")
	if err := h.boot(ctx, b, p, r, vm); err != nil {
		return err
	}
	slog.Info("booted", "sandbox", r.id, "ms", time.Since(began).Milliseconds())
	return h.started(p, r)
}

// started records that a VM runs. The VM is fine, so it isn't given up for a disk that is slow or full for a moment.
func (h *host) started(p place, r record, keep ...int) error {
	if err := p.tidy(keep...); err != nil {
		slog.Warn("old images are left", "sandbox", r.id, "error", err)
	}
	var err error
	for range 10 {
		if err = h.store.setState(r.id, running); err == nil || errors.Is(err, errDeleted) {
			return err
		}
		time.Sleep(time.Second)
	}
	return err
}

func (h *host) boot(ctx context.Context, b *box, p place, r record, vm json.RawMessage) error {
	if err := h.launch(ctx, p); err != nil {
		return err
	}
	if err := p.vmm(ctx, "vm.create", vm); err != nil {
		return err
	}
	if err := p.vmm(ctx, "vm.boot", nil); err != nil {
		return err
	}
	at("boot: running")
	b.console.clear()
	h.watch(r)
	if err := p.waitForGuest(ctx); err != nil {
		return fmt.Errorf("%w; its console ends with: %q", err, b.console.tail(1000))
	}
	return nil
}

// mayStart says what is wrong with this server as a whole, so that no sandbox may start.
func (h *host) mayStart(ctx context.Context) error {
	return errors.Join(h.config.checkKernel(), checkFirewall(ctx))
}

// launch starts an empty VM process on a place where none is left.
func (h *host) launch(ctx context.Context, p place) error {
	if err := h.mayStart(ctx); err != nil {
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

// takeAway removes everything a sandbox has on this server, and then its record. The caller holds the box.
func (h *host) takeAway(b *box, r record) error {
	ctx, p := context.Background(), h.config.place(r.slot)
	if err := p.stopUnit(ctx); err != nil {
		return err
	}
	if err := errors.Join(p.removeTap(ctx), remove(p.dir)); err != nil {
		return err
	}
	// Without a record its slot is free, and what watched its VM must not find the next one there.
	b.mu.Lock()
	b.vms++
	b.mu.Unlock()
	if err := h.store.remove(r.id); err != nil {
		return err
	}
	b.console.clear()
	// Now, because rules can be set for as long as there is a record.
	b.rules.Lock()
	defer b.rules.Unlock()
	h.book.drop(r.id, true)
	return nil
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
		return h.taken(id)
	}
	if r, err = h.visible(id); err != nil || r.state != stopped {
		b.release()
		return r.state, err
	}
	return h.begin(waiting, b, "start", id, func(o *offer) error {
		// One that couldn't be ended reads an image that the record of a start no longer names.
		if h.config.place(r.slot).hasVM() {
			if err := h.settle(b, r); err != nil {
				return err
			}
		}
		held := r.held
		if r.nextImage == 0 {
			held = 0
		}
		err := h.admit(o, id, held, func() (err error) {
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
	err := h.start(b, r)
	if err == nil {
		return nil
	}
	p := h.config.place(r.slot)
	stop := p.stopUnit(context.Background())
	err = errors.Join(err, stop)
	if unknown := h.store.setState(r.id, stopped); unknown != nil && !errors.Is(unknown, errDeleted) {
		h.lost(r.id, errors.Join(err, unknown))
	}
	if stop == nil {
		// The image it started from is used, and a VM that may still be there reads it.
		err = errors.Join(err, p.tidy())
	}
	return err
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
	// First, so a create that waits for room is either refused or already has a record here.
	if err := h.store.markDeleted(id, time.Now()); err != nil {
		return err
	}
	r, err := h.store.get(id)
	if errors.Is(err, errDeleted) {
		h.forget(id)
		return nil
	}
	if err != nil {
		return err
	}
	if err := h.store.setState(id, deleting); err != nil {
		return err
	}

	b := h.box(id)
	// At once, because a sleep or a copy may hold the sandbox for minutes. No rule can be set for it any more.
	b.rules.Lock()
	h.book.drop(id, true)
	b.rules.Unlock()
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
	if _, err := h.store.get(r.id); err != nil {
		if errors.Is(err, errDeleted) {
			h.forget(r.id)
			return nil
		}
		return err
	}
	return h.erase(b, r)
}

// erase removes what a deleted sandbox has, and what this process keeps for it. The caller holds the box.
func (h *host) erase(b *box, r record) error {
	if err := h.takeAway(b, r); err != nil {
		return err
	}
	h.forget(r.id)
	return nil
}

// forget lets go of the box of an ID that was deleted and has no record. Whoever still waits for that box, or gets a new
// one, finds the ID deleted. Any other ID may be made again, by somebody who waits for this box already.
func (h *host) forget(id string) {
	if _, err := h.store.get(id); !errors.Is(err, errDeleted) {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.boxes, id)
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

// guest is the helper in such a sandbox.
func (h *host) guest(id string) (guest, func(), error) {
	p, done, err := h.use(id)
	return p.guest(), done, err
}
