package main

import (
	"context"
	"fmt"
	"log/slog"
	"maps"
	"strings"
	"sync"

	"golang.org/x/time/rate"
)

const (
	// The longest value in a line, in bytes.
	maxLogged = 4096
	// The lines of one kind that a sandbox may cause at once. After that it is one a second.
	linesAtOnce = 100
)

// sparing is what every line goes through on its way to the log. All sandboxes share the log, and what runs in one decides
// how often something is said about it, and some of what is said. So it cuts long values, and it drops the lines of a
// sandbox that causes too many of one kind.
type sparing struct {
	slog.Handler

	mu sync.Mutex
	// By sandbox and message.
	kinds map[[2]string]*rate.Limiter
}

func newSparing(to slog.Handler) *sparing {
	return &sparing{Handler: to, kinds: map[[2]string]*rate.Limiter{}}
}

func (h *sparing) Handle(ctx context.Context, r slog.Record) error {
	kind := [2]string{"", r.Message}
	short := slog.NewRecord(r.Time, r.Level, cut(r.Message), r.PC)
	r.Attrs(func(a slog.Attr) bool {
		// The others are numbers and the like.
		if a.Value = a.Value.Resolve(); a.Value.Kind() == slog.KindString || a.Value.Kind() == slog.KindAny {
			a.Value = slog.StringValue(cut(fmt.Sprint(a.Value.Any())))
		}
		if a.Key == "sandbox" {
			kind[0] = a.Value.String()
		}
		short.AddAttrs(a)
		return true
	})
	if !h.allow(kind) {
		return nil
	}
	return h.Handler.Handle(ctx, short)
}

func (h *sparing) allow(kind [2]string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.kinds[kind] == nil {
		if len(h.kinds) >= 1000 {
			// One that has all its lines left is as good as a new one.
			maps.DeleteFunc(h.kinds, func(_ [2]string, l *rate.Limiter) bool { return l.Tokens() >= linesAtOnce })
		}
		h.kinds[kind] = rate.NewLimiter(1, linesAtOnce)
	}
	return h.kinds[kind].Allow()
}

func cut(text string) string {
	if len(text) <= maxLogged {
		return text
	}
	return strings.ToValidUTF8(text[:maxLogged], "") + "…"
}
