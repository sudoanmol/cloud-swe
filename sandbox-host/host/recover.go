package main

import (
	"context"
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
		go func() {
			defer b.release()
			h.logged("recovery", r.id, h.settle(b, r))
		}()
	}
	return nil
}

func (h *host) settle(b *box, r record) error {
	background := context.Background()
	p := h.config.place(r.slot)
	switch r.state {
	case deleting:
		return h.erase(r)
	case creating:
		// Nobody was told that it was ready, so it starts over.
		return h.build(b, r)
	case stopped:
		// Frozen when that was recorded, and not ended yet.
		if err := p.stopUnit(background); err != nil {
			return err
		}
		return p.tidy(r.nextImage)
	}

	ended, err := p.unitEnded(background)
	if err != nil {
		return err
	}
	if !ended {
		// Halfway through a sleep or a wake it may be frozen, or busy with its image.
		ctx, cancel := context.WithTimeout(background, saveWithin)
		defer cancel()
		h.watch(r)
		if err := p.goOn(ctx); err == nil {
			if r.state == starting {
				if err := h.store.setState(r.id, running); err != nil {
					return err
				}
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
	if err := p.stopUnit(background); err != nil {
		return err
	}
	if err := h.store.setState(r.id, stopped); err != nil {
		return err
	}
	return p.tidy()
}

// tend looks after the sandboxes for as long as this process runs.
func (h *host) tend() {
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
		if stoppedWorking && h.config.clearCaches {
			go h.clearCache(r)
		}
		if r.maySleep(forIdle, now) && !wait {
			go func() {
				err := h.sleepNow(r.id, forIdle)
				if err != nil {
					slog.Error("no sleep", "sandbox", r.id, "error", err)
					b.mu.Lock()
					b.noSleepBefore = time.Now().Add(time.Minute)
					b.mu.Unlock()
				}
			}()
		}
	}
	return h.relieve()
}
