package main

import (
	"cmp"
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// Memory that stays available while a new sandbox starts. All of them together may use the server's memory but 4 GB
	// (../deploy/install.sh), and swap among themselves beyond that. These are more, so that room is made before.
	hostReserve = 5 << 30
	// Below these, file caches are cleared, and idle sandboxes put to sleep.
	clearBelow = 8 << 30
	sleepBelow = hostReserve
	// A sandbox takes a while to use the memory it will use. Until then, what it may still take is counted.
	settling = 6 * time.Minute
)

type step string

const (
	enough   step = "enough"
	clearing step = "clear"
	waiting  step = "wait"
	sleepOne step = "sleep"
	full     step = "full"
)

// nextStep decides what to do about memory. Below clearBelow caches are cleared, once; below sleepBelow an idle sandbox
// goes to sleep, one at a time. One that is falling asleep already gives its memory back in a moment. A sandbox that works
// is never touched.
func nextStep(available, clearBelow, sleepBelow int64, canClear, falling, haveIdle bool) step {
	switch {
	case available >= max(clearBelow, sleepBelow):
		return enough
	case canClear:
		return clearing
	case available >= sleepBelow:
		return enough
	case falling:
		return waiting
	case haveIdle:
		return sleepOne
	}
	return full
}

// A start is a sandbox that began not long ago: what it is expected to hold, and what it uses already.
type start struct{ expected, uses int64 }

// needed is how much memory must be available before one more sandbox starts.
func needed(count, held int64, recent []start) int64 {
	need := hostReserve + max(count, held)
	for _, s := range recent {
		need += max(0, max(count, s.expected)-s.uses)
	}
	return need
}

func (h *host) needed(held int64) (int64, error) {
	records, err := h.store.all()
	if err != nil {
		return 0, err
	}
	var recent []start
	for _, r := range records {
		// One that is being deleted may still be starting.
		if r.state == creating || r.state == starting || r.state != stopped && time.Since(r.startedAt) < settling {
			recent = append(recent, start{r.held, h.config.place(r.slot).uses()})
		}
	}
	return needed(h.config.countMB<<20, held, recent), nil
}

// An offer is a caller that waits for room. Either the start takes it or the caller takes it back, so a caller that was
// told that there is no room never gets a sandbox after all.
type offer struct{ taken atomic.Bool }

func (o *offer) take() bool { return o.taken.CompareAndSwap(false, true) }

// admit makes room for one more sandbox and records its start, as one decision. It fails with errNoMemory. A server that
// may start none says so first: once a start is recorded, the sandbox's image is used.
func (h *host) admit(o *offer, id string, held int64, record func() error) error {
	if err := h.mayStart(context.Background()); err != nil {
		return err
	}
	// Go serves the ones that wait here in turn.
	h.deciding.Lock()
	defer h.deciding.Unlock()
	over := func() bool { return o.taken.Load() || h.closing.Load() }
	var need int64
	ok, err := h.makeRoom(over, true, func() (_, _ int64, err error) {
		need, err = h.needed(held)
		return need, need, err
	})
	if err != nil {
		return err
	}
	given := ok && !h.closing.Load() && o.take()
	available, _ := availableMemory()
	slog.Info("room asked for", "sandbox", id, "given", given, "neededMB", need>>20, "availableMB", available>>20)
	if !given {
		return errNoMemory
	}
	return record()
}

// relieve keeps memory available while sandboxes grow.
func (h *host) relieve() error {
	if !h.deciding.TryLock() {
		return nil
	}
	defer h.deciding.Unlock()
	canClear := time.Since(h.cleared) > 30*time.Second
	_, err := h.makeRoom(h.closing.Load, canClear, func() (int64, int64, error) { return clearBelow, sleepBelow, nil })
	return err
}

// makeRoom takes one step after another until there is enough memory, and says whether there is. It holds no sandbox
// while it waits, and skips one that somebody else holds. The caller holds `deciding`.
func (h *host) makeRoom(over func() bool, canClear bool, levels func() (clearBelow, sleepBelow int64, err error)) (bool, error) {
	tried := map[string]bool{}
	for !over() {
		available, err := availableMemory()
		if err != nil {
			return false, err
		}
		clearBelow, sleepBelow, err := levels()
		if err != nil {
			return false, err
		}
		records, err := h.store.all()
		if err != nil {
			return false, err
		}
		idle, falling := h.idle(records, tried), h.falling(records)
		next := nextStep(available, clearBelow, sleepBelow, canClear, falling != nil, len(idle) > 0)
		if next != enough {
			slog.Info("memory is short", "step", next, "availableMB", available>>20, "neededMB", max(clearBelow, sleepBelow)>>20)
		}
		switch next {
		case enough:
			return true, nil
		case full:
			return false, nil
		case clearing:
			canClear = false
			h.clearCaches(max(clearBelow, sleepBelow))
		case waiting:
			// Until its VM is gone, or until nobody waits for this any more. A sleep never waits for `deciding`.
			for ended := false; !ended && !over(); {
				select {
				case <-falling:
					ended = true
				case <-time.After(100 * time.Millisecond):
				}
			}
		case sleepOne:
			tried[idle[0].id] = true
			if err := h.sleepNow(idle[0].id, forRoom); err != nil {
				slog.Warn("no sleep", "sandbox", idle[0].id, "error", err)
			}
		}
	}
	return false, nil
}

// falling is closed when a sleep that is under way now has ended, whoever began it. It is nil without one.
func (h *host) falling(records []record) <-chan struct{} {
	for _, r := range records {
		b := h.box(r.id)
		b.mu.Lock()
		settled, because := b.settled, b.because
		b.mu.Unlock()
		if settled != nil && because != recovery {
			return settled
		}
	}
	return nil
}

// idle returns the sandboxes that may sleep to make room, longest idle first.
func (h *host) idle(records []record, but map[string]bool) []record {
	now := time.Now()
	records = slices.DeleteFunc(slices.Clone(records), func(r record) bool {
		return but[r.id] || !r.maySleep(forRoom, now) || h.box(r.id).sleepsLater(now)
	})
	slices.SortFunc(records, func(a, b record) int { return a.activeAt.Compare(b.activeAt) })
	return records
}

// clearCaches has sandboxes give back the memory that only holds files: idle ones first, and then those that work.
func (h *host) clearCaches(until int64) {
	h.cleared = time.Now()
	records, err := h.store.all()
	if err != nil {
		return
	}
	for _, working := range []bool{false, true} {
		var all sync.WaitGroup
		for _, r := range records {
			if r.state == running && r.working(time.Now()) == working {
				all.Go(func() { h.clearCache(r) })
			}
		}
		all.Wait()
		// The VM reports what it freed after two seconds.
		for range 30 {
			if available, err := availableMemory(); err != nil || available >= until {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
}

// clearCache is only an attempt: it holds nothing, so the sandbox may go to sleep or be deleted meanwhile.
func (h *host) clearCache(r record) {
	b := h.box(r.id)
	b.mu.Lock()
	settling := b.settled != nil
	b.mu.Unlock()
	if settling {
		return
	}
	freed, err := h.config.place(r.slot).ask(context.Background(), 5*time.Second, guestCall{Op: "reclaim"}, nil)
	if err != nil {
		slog.Warn("caches not cleared", "sandbox", r.id, "error", err)
		return
	}
	slog.Info("caches cleared", "sandbox", r.id, "beforeMB", freed.Before>>20, "afterMB", freed.After>>20, "biggest", freed.biggest(), "swapMB", freed.Swap>>20)
}

// Where systemd keeps the units of all VMs, each in a folder of its own. A test has another one.
var cgroups = "/sys/fs/cgroup/cswe.slice"

func (p place) cgroup(file string) string { return filepath.Join(cgroups, p.unit(), file) }

// hasVM is whether anything is left of its VM's process. unitEnded proves it, but costs more.
func (p place) hasVM() bool { return exists(p.cgroup("")) }

// memoryStat reads what the VM's process has, by the kernel's names.
func (p place) memoryStat() map[string]int64 { return memoryStat(p.cgroup("")) }

func memoryStat(cgroup string) map[string]int64 {
	found := map[string]int64{}
	content, _ := os.ReadFile(filepath.Join(cgroup, "memory.stat"))
	for line := range strings.Lines(string(content)) {
		var name string
		var bytes int64
		if n, _ := fmt.Sscanf(line, "%s %d", &name, &bytes); n == 2 {
			found[name] = bytes
		}
	}
	var swapped int64
	content, _ = os.ReadFile(filepath.Join(cgroup, "memory.swap.current"))
	_, _ = fmt.Sscan(string(content), &swapped)
	found["swapped"] = swapped
	return found
}

// uses is the memory that only the VM's end would give back.
func (p place) uses() int64 { return uses(p.memoryStat()) }

// What is in swap and in memory counts once.
func uses(stat map[string]int64) int64 {
	return stat["anon"] + stat["shmem"] + stat["swapped"] - stat["swapcached"]
}

// waitedForMemory is the share of the last 10 seconds, in percent, in which something in a sandbox's VM waited for memory.
func waitedForMemory() (percent float64) {
	content, _ := os.ReadFile(filepath.Join(cgroups, "memory.pressure"))
	_, _ = fmt.Sscanf(string(content), "some avg10=%f", &percent)
	return percent
}

// setVictim says whether this VM should be the first to die when memory runs out completely.
func (p place) setVictim(first bool) {
	score := "500"
	if first {
		score = "900"
	}
	content, _ := os.ReadFile(p.cgroup("cgroup.procs"))
	for _, pid := range strings.Fields(string(content)) {
		file := "/proc/" + pid + "/oom_score_adj"
		if now, err := os.ReadFile(file); err == nil && cmp.Compare(strings.TrimSpace(string(now)), score) != 0 {
			_ = os.WriteFile(file, []byte(score), 0)
		}
	}
}
