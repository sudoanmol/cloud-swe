package main

import (
	"context"
	"errors"
	"log/slog"
	"time"
)

// recover settles what a restart of this service, or of the whole server, interrupted. VMs run in units of their own, so
// they may have gone on. It holds every sandbox it has work on before the first call is answered.
func (h *host) recover() error {
	records, err := h.store.all()
	if err != nil {
		return err
	}
	for _, r := range records {
		b := h.box(r.id)
		b.changing <- struct{}{}
		// Nobody is told that it runs before that is known.
		end, _ := b.quiet(recovery)
		go func() {
			defer b.release()
			defer end()
			h.logged("recovery", r.id, h.settle(b, r))
		}()
	}
	return nil
}

// settleAgain does what an earlier try left undone: a VM that didn't end in time, or files that didn't go. While nobody
// holds a sandbox it runs and has a VM, or it is stopped and has none. Everything else is work that somebody gave up.
func (h *host) settleAgain() error {
	records, err := h.store.all()
	if err != nil {
		return err
	}
	unsettled := func(r record) bool {
		hasVM := h.config.place(r.slot).hasVM()
		return !(r.state == running && hasVM || r.state == stopped && !hasVM)
	}
	for _, r := range records {
		if !unsettled(r) {
			continue
		}
		b := h.box(r.id)
		if !b.tryAcquire() {
			continue
		}
		// One may need minutes, and the others shouldn't wait for it.
		go func() {
			defer b.release()
			// Somebody may have been done with it just now.
			now, err := h.store.get(r.id)
			if errors.Is(err, errDeleted) || errors.Is(err, errGone) {
				h.forget(r.id)
				return
			}
			if err == nil {
				// No start may begin after the end of this process has.
				if !unsettled(now) || h.closing.Load() {
					return
				}
				err = h.settle(b, now)
			}
			h.logged("another try", r.id, err)
		}()
	}
	return nil
}

func (h *host) settle(b *box, r record) error {
	background := context.Background()
	p := h.config.place(r.slot)
	switch r.state {
	case deleting:
		return h.erase(b, r)
	case creating:
		// Half its files are worth nothing. No VM has run on them, and nobody was told that it was ready.
		return h.undo(b, r)
	case stopped:
		// Frozen when that was recorded, and not ended yet.
		if err := p.stopUnit(background); err != nil {
			return err
		}
		return p.tidy(r.nextImage)
	}

	// If systemd can't say, its VM may be there.
	if ended, err := p.unitEnded(background); err != nil || !ended {
		// Halfway through a sleep or a wake it may be frozen, or busy with its image.
		ctx, cancel := context.WithTimeout(background, saveWithin)
		defer cancel()
		h.watch(r)
		if err := p.goOn(ctx); err == nil {
			if r.state == starting {
				return h.started(p, r, r.usedImage)
			}
			return p.tidy(r.usedImage)
		} else {
			slog.Error("a VM can't be taken over", "sandbox", r.id, "error", err)
		}
	}
	if r.state == starting {
		// Its image is used, whether or not the VM got to run.
		r.usedImage = 0
		return h.restart(b, r)
	}
	return h.giveUp(p, r)
}

// tend looks after the sandboxes for as long as this process runs.
func (h *host) tend() {
	go func() {
		for !h.closing.Load() {
			// Often, because sandboxes can fill the disk fast.
			wait := 10 * time.Second
			if err := errors.Join(h.store.checkpoint(), h.settleAgain(), h.clean(time.Now())); err != nil {
				slog.Error("cleaning failed", "error", err)
				wait = time.Minute
			}
			time.Sleep(wait)
		}
	}()
	for range time.Tick(2 * time.Second) {
		if h.closing.Load() {
			return
		}
		if err := h.look(time.Now()); err != nil {
			slog.Error("a look at the sandboxes failed", "error", err)
		}
	}
}

func (h *host) look(now time.Time) error {
	records, err := h.store.all()
	if err != nil {
		return err
	}
	for _, r := range records {
		if r.state != running {
			continue
		}
		b, working := h.box(r.id), r.working(now)
		b.mu.Lock()
		stoppedWorking := b.working && !working
		b.working = working
		wait := now.Before(b.noSleepBefore)
		b.mu.Unlock()
		// When memory runs out completely, an idle VM dies before one that works.
		h.config.place(r.slot).setVictim(!working)
		if stoppedWorking {
			go h.clearCache(r)
		}
		if !r.maySleep(forIdle, now) || wait {
			continue
		}
		select {
		case h.idling <- struct{}{}:
			go func() {
				defer func() { <-h.idling }()
				if err := h.sleepNow(r.id, forIdle); err != nil {
					h.logged("sleep", r.id, err)
					b.mu.Lock()
					b.noSleepBefore = time.Now().Add(time.Minute)
					b.mu.Unlock()
				}
			}()
		default:
		}
	}
	return h.relieve()
}
