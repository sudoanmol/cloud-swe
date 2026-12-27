package main

import (
	"context"
	"errors"
	"sync"
	"time"
)

// A source is the sandbox a copy is made from. It is awake, and held until its disk is copied.
type source struct {
	host  *host
	id    string
	place place
	// Lets go of it. Safe to call again.
	free func()
}

// copy makes a new sandbox with the files of another one, and none of what runs there.
func (h *host) copy(ctx context.Context, from, id, installation string) (state, error) {
	return h.make(ctx, id, installation, &source{host: h, id: from})
}

func (s *source) hold(ctx context.Context) error {
	if s == nil {
		return nil
	}
	b := s.host.box(s.id)
	if err := b.acquire(ctx); err != nil {
		return errBusy
	}
	s.free = sync.OnceFunc(b.release)
	r, err := s.host.visible(s.id)
	if err == nil && r.state != running {
		err = errPaused
	}
	if err != nil {
		s.free()
		return err
	}
	s.place = s.host.config.place(r.slot)
	return nil
}

func (s *source) release() {
	if s != nil {
		s.free()
	}
}

// clone copies its disk while nothing writes to it.
func (s *source) clone(to place) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	if err := clone(s.place.kernel(), to.kernel(), to.uid); err != nil {
		return err
	}
	for range 3 {
		// Most of what waits to be written is written before the disk stands still.
		if _, err := s.place.ask(ctx, 30*time.Second, guestCall{Op: "sync"}, nil); err != nil {
			return err
		}
		if err := s.place.flush(s.place.disk()); err != nil {
			return err
		}
		held, err := s.cloneFrozen(ctx, to)
		if held || err != nil {
			return err
		}
	}
	return errors.New("its disk didn't stand still for long enough")
}

// cloneFrozen says whether the disk stood still until the copy was made. If it didn't, the copy may be damaged.
func (s *source) cloneFrozen(ctx context.Context, to place) (bool, error) {
	frozen, err := s.place.callGuest(ctx, guestCall{Op: "freeze"}, nil)
	if err != nil {
		return false, err
	}
	defer frozen.Close()
	if err := clone(s.place.disk(), to.disk(), to.uid); err != nil {
		return false, err
	}
	if _, err := frozen.Write([]byte{0}); err != nil {
		return false, err
	}
	end, err := frozen.readAnswer(maxAnswer)
	return end.Held, err
}
