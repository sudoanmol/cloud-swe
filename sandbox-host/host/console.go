package main

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"sync"
	"time"

	"golang.org/x/time/rate"
)

const consoleBytes = 64 << 10

// A console keeps the end of what a VM wrote to its serial port, to say why one didn't start, and reports what the VM's
// kernel killed.
type console struct {
	sandbox string
	// The sandbox's share of the log (box).
	lines *rate.Limiter

	mu   sync.Mutex
	text []byte
	// The line that isn't whole yet.
	line []byte
}

func (c *console) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.text = append(c.text, p...)
	c.line = append(c.line, p...)
	for {
		line, rest, whole := bytes.Cut(c.line, []byte("\n"))
		if !whole {
			break
		}
		logKills(c.sandbox, string(line), c.lines)
		c.line = rest
	}
	if len(c.line) > 4096 {
		c.line = nil
	}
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
				_, _ = io.Copy(b.console, conn)
				conn.Close()
			}
			if ended, err := p.unitEnded(context.Background()); err == nil && ended {
				break
			}
			time.Sleep(time.Second)
		}
		h.logged("check of a VM that ended", r.id, h.ended(b, r))
	}()
}

func (h *host) ended(b *box, r record) error {
	b.changing <- struct{}{}
	defer b.release()
	now, err := h.store.get(r.id)
	if err != nil || now.state != running {
		return nil
	}
	// It may have been started again since.
	if ended, err := h.config.place(r.slot).unitEnded(context.Background()); err != nil || !ended {
		return err
	}
	why, _ := command(context.Background(), "systemctl", "show", "--property=Result", "--value", h.config.place(r.slot).unit())
	slog.Warn("a VM ended by itself", "sandbox", r.id, "reason", why)
	h.book.drop(r.id, false)
	return h.store.setState(r.id, stopped)
}
