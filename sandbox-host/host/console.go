package main

import (
	"context"
	"io"
	"sync"
	"time"
)

const consoleBytes = 64 << 10

// A console keeps the end of what a VM wrote to its serial port, to say why one didn't start.
type console struct {
	mu   sync.Mutex
	text []byte
}

func (c *console) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.text = append(c.text, p...)
	if extra := len(c.text) - consoleBytes; extra > 0 {
		c.text = append([]byte(nil), c.text[extra:]...)
	}
	return len(p), nil
}

func (c *console) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.text = nil
}

func (c *console) tail(n int) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return string(c.text[max(0, len(c.text)-n):])
}

// watch reads the sandbox's serial port until its VM ends, and then records that it stopped, unless somebody here ended
// it. A VM can end by itself: the agent can turn it off.
func (h *host) watch(r record) {
	b, p := h.box(r.id), h.config.place(r.slot)
	b.mu.Lock()
	b.vms++
	vm := b.vms
	b.mu.Unlock()
	replaced := func() bool {
		b.mu.Lock()
		defer b.mu.Unlock()
		return b.vms != vm
	}
	go func() {
		for !replaced() {
			if conn, err := p.dial(context.Background(), p.serial()); err == nil {
				// Asked again, because it may be the VM of the slot's next sandbox that answered.
				if !replaced() {
					_, _ = io.Copy(b.console, conn)
				}
				conn.Close()
			}
			if ended, err := p.unitEnded(context.Background()); err == nil && ended {
				break
			}
			time.Sleep(time.Second)
		}
		h.logged("check of a VM that ended", r.id, h.ended(b, r, replaced))
	}()
}

func (h *host) ended(b *box, r record, replaced func() bool) error {
	b.changing <- struct{}{}
	defer b.release()
	if replaced() {
		return nil
	}
	now, err := h.store.get(r.id)
	if err != nil || now.state != running {
		return nil
	}
	p := h.config.place(r.slot)
	// Its image may go only when no VM is left that reads it.
	if ended, err := p.unitEnded(context.Background()); err != nil || !ended {
		return err
	}
	h.book.drop(r.id, false)
	if err := h.store.setState(r.id, stopped); err != nil {
		return err
	}
	// The image it woke from is used.
	return p.tidy()
}
