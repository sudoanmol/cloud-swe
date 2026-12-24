package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
	"golang.org/x/time/rate"
)

// chats holds the chat each sandbox belongs to, so that every line about one names both. It is only for the log.
var chats sync.Map

// newLogger writes one JSON line for each event, with the names the app server's log uses for the same things:
// deploy/logs.sh puts the two together. No line may hold a header, a query, a body, a command, a file's name or content.
func newLogger() *slog.Logger {
	return slog.New(withChat{slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{ReplaceAttr: func(groups []string, a slog.Attr) slog.Attr {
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
	}})})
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

// What the kernel says when it ends a process because memory ran out.
var killed = regexp.MustCompile(`Killed process \d+ \((.*)\) .*anon-rss:(\d+)kB`)

var unprintable = regexp.MustCompile(`[^\w.:/ -]`)

// process is the name of a program in a VM as a line of the log may hold it: Linux allows 15 characters.
func process(name string) string { return unprintable.ReplaceAllString(name[:min(len(name), 15)], "?") }

// logKills reports the processes that died for want of memory inside the VM, from a line of its serial port.
func logKills(id, line string, lines *rate.Limiter) {
	if found := killed.FindStringSubmatch(line); found != nil && lines.Allow() {
		kb, _ := strconv.ParseInt(found[2], 10, 64)
		slog.Warn("process killed for memory", "sandbox", id, "process", process(found[1]), "mb", kb>>10)
	}
}

// biggest names the processes that hold most of the sandbox's memory, by name only.
func (a guestAnswer) biggest() string {
	names := make([]string, min(len(a.Largest), 3))
	for i, one := range a.Largest[:len(names)] {
		names[i] = fmt.Sprintf("%s %d MB", process(one.Name), one.Bytes>>20)
	}
	return strings.Join(names, ", ")
}

// measure logs every minute what each sandbox that is awake uses, and what this server has left.
func (h *host) measure() {
	cpu := map[string]int64{}
	last := time.Now()
	for now := range time.Tick(time.Minute) {
		if h.closing.Load() {
			return
		}
		records, err := h.store.all()
		if err != nil {
			slog.Error("nothing measured", "error", err)
			continue
		}
		used, awake := map[string]int64{}, 0
		for _, r := range records {
			if r.state != running {
				continue
			}
			awake++
			p := h.config.place(r.slot)
			stat := p.memoryStat()
			used[r.id] = p.cpuTime()
			fields := []any{"sandbox", r.id, "heldMB", (stat["anon"] + stat["shmem"]) >> 20, "swapMB", stat["swapped"] >> 20,
				"diskMB", p.diskUsed() >> 20, "working", r.working(now)}
			if before, ok := cpu[r.id]; ok {
				fields = append(fields, "cpuPercent", max(0, used[r.id]-before)*100/now.Sub(last).Microseconds())
			}
			// One that falls asleep meanwhile doesn't answer.
			if inside, err := p.ask(context.Background(), 5*time.Second, guestCall{Op: "usage"}, nil); err == nil {
				fields = append(fields, "usedMB", inside.Use>>20)
			}
			slog.Info("sandbox uses", fields...)
		}
		cpu, last = used, now
		h.measureHost(awake, len(records))
	}
}

func (h *host) measureHost(awake, all int) {
	var info unix.Sysinfo_t
	available, err := availableMemory()
	disk, diskErr := diskSpace(h.config.data)
	if err != nil || diskErr != nil || unix.Sysinfo(&info) != nil {
		slog.Error("the server was not measured")
		return
	}
	unit := int64(info.Unit)
	slog.Info("server uses", "awake", awake, "sandboxes", all, "availableMB", available>>20,
		"swapFreeMB", int64(info.Freeswap)*unit>>20, "swapMB", int64(info.Totalswap)*unit>>20,
		"diskFreeMB", disk.free>>20, "diskMB", disk.total>>20, "load", fmt.Sprintf("%.2f", float64(info.Loads[0])/(1<<16)))
}

// cpuTime is how long the VM has run on all CPUs together, in microseconds.
func (p place) cpuTime() int64 {
	content, _ := os.ReadFile(p.cgroup("cpu.stat"))
	var used int64
	_, _ = fmt.Sscanf(string(content), "usage_usec %d", &used)
	return used
}

func (p place) diskUsed() int64 {
	var s unix.Stat_t
	if unix.Lstat(p.disk(), &s) != nil {
		return 0
	}
	return s.Blocks * 512
}
