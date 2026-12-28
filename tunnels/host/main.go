// cloud-swe-tunnels runs beside the app server and holds SSH tunnels and the secret-injecting HTTPS proxy for cloud
// sandboxes.
package main

import (
	"context"
	"flag"
	"log/slog"
	"os"
	"strings"
	"sync"
)

// Set at build time to the commit it was built from.
var version = "dev"

// chats holds the chat each sandbox belongs to, so that every line about one names both. It is only for the log.
var chats sync.Map

func main() {
	slog.SetDefault(newLogger())
	data := flag.String("data", "/var/lib/cloud-swe-tunnels", "folder holding the CA and SSH key")
	socket := flag.String("tunnels", "/run/cloud-swe-tunnels/api.sock", "Unix socket to answer on")
	flag.Parse()

	if err := runTunnels(*data, *socket); err != nil {
		slog.Error("stopped", "error", err)
		os.Exit(1)
	}
}

// newLogger writes one JSON line for each event, with the names the app server's log uses for the same things:
// deploy/logs.sh puts the two together. No line may hold a header, a query, a body, a command, a file's name or content.
func newLogger() *slog.Logger {
	return slog.New(newSparing(withChat{slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
		switch a.Key {
		case slog.TimeKey:
			return slog.String("time", a.Value.Time().UTC().Format("2006-01-02T15:04:05.000Z"))
		case slog.MessageKey:
			text := a.Value.String()
			return slog.String("event", strings.ToUpper(text[:1])+text[1:])
		case slog.LevelKey:
			return slog.String("level", strings.ToLower(a.Value.String()))
		}
		return a
	}})}))
}

type withChat struct{ slog.Handler }

func (h withChat) Handle(ctx context.Context, r slog.Record) error {
	r.Attrs(func(a slog.Attr) bool {
		if a.Key != "sandbox" {
			return true
		}
		if chat, ok := chats.Load(a.Value.String()); ok && chat != "" {
			r.AddAttrs(slog.Any("chat", chat))
		}
		return false
	})
	return h.Handler.Handle(ctx, r)
}
