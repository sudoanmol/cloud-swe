package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A logged log can be read while something still writes to it.
type logged struct {
	mu   sync.Mutex
	text bytes.Buffer
}

func (l *logged) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.Write(p)
}

func (l *logged) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.String()
}

func (l *logged) Reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.text.Reset()
}

// logInto sends the log to a buffer until the test ends, the way it goes to the journal.
func logInto(t *testing.T) *logged {
	var log logged
	old := slog.Default()
	slog.SetDefault(slog.New(newSparing(withChat{slog.NewTextHandler(&log, nil)})))
	t.Cleanup(func() { slog.SetDefault(old) })
	return &log
}

func TestWhatASandboxCanLog(t *testing.T) {
	log := logInto(t)
	long := strings.Repeat("a", 1<<20)
	for range 1000 {
		slog.Warn("caches not cleared", "sandbox", first, "error", errors.New(long))
	}
	if lines := strings.Count(log.String(), "\n"); lines < 50 || lines > 150 {
		t.Errorf("1000 lines of one sandbox left %d", lines)
	}
	if len(log.String()) > 150*(maxLogged+200) {
		t.Errorf("they left %d bytes", len(log.String()))
	}
	log.Reset()
	slog.Warn("caches not cleared", "sandbox", second, "error", long)
	slog.Info("asleep", "sandbox", first)
	if lines := strings.Count(log.String(), "\n"); lines != 2 {
		t.Errorf("another sandbox and another kind of line left %d lines, not 2", lines)
	}
}

// Whatever answers inside a VM, little of it is read, and nothing of it is repeated.
func TestAHelpersAnswerIsShort(t *testing.T) {
	_, p := testServer(t)
	var begin string
	var sent atomic.Int64
	fakeGuest(t, p, func(_ guestCall, conn net.Conn, _ *bufio.Reader) {
		n, _ := io.Copy(conn, io.MultiReader(strings.NewReader(begin), io.LimitReader(zeros{}, 8<<20)))
		sent.Store(n)
	})
	for _, begin = range []string{"", `{"use":"planted"}` + "\n", `planted` + "\n", `{"exitCode":` + strings.Repeat("9", 1000) + "}\n"} {
		sent.Store(-1)
		_, err := p.ask(context.Background(), 10*time.Second, guestCall{Op: "reclaim"}, nil)
		if err == nil || strings.Contains(err.Error(), "planted") || len(err.Error()) > 200 {
			t.Errorf("after %.20q the error is %.300v", begin, err)
		}
		for sent.Load() < 0 {
			time.Sleep(time.Millisecond)
		}
		if n := sent.Load(); n > 4<<20 {
			t.Errorf("after %.20q it took %d bytes", begin, n)
		}
	}
}
