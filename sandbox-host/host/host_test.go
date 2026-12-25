package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const (
	first  = "00000000-0000-4000-8000-000000000001"
	second = "00000000-0000-4000-8000-000000000002"
)

var testToken = strings.Repeat("t", 32)

func testStore(t *testing.T) *store {
	s, err := openStore(filepath.Join(t.TempDir(), "host.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.db.Close() })
	return s
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestPlacesNeverOverlap(t *testing.T) {
	seen := map[string]int{}
	for _, slot := range []int{1, 2, 63, 64, 255, 256, slots - 1} {
		p := config{data: "/srv/cswe"}.place(slot)
		for _, value := range []string{p.dir, p.tap, p.host.String(), p.addr.String(), p.mac} {
			if other, taken := seen[value]; taken {
				t.Errorf("slots %d and %d share %s", other, slot, value)
			}
			seen[value] = slot
		}
		if !strings.HasPrefix(p.addr.String(), "10.200.") {
			t.Errorf("slot %d is outside the network: %s", slot, p.addr)
		}
	}
}

// The first call may still wait for room when the next one gives up, and then nothing was made or woken for either.
func TestAnEarlierCallThatWaitsForRoom(t *testing.T) {
	h := &host{store: testStore(t), boxes: map[string]*box{}}
	ended, end := context.WithCancel(context.Background())
	end()
	must(t, h.box(first).acquire(context.Background()))
	if now, err := h.create(ended, first, owner{"installation", "chat"}); !errors.Is(err, errNoMemory) {
		t.Errorf("a second create answers %q, %v", now, err)
	}
	_, err := h.store.insert(first, owner{"installation", "chat"}, time.Now(), time.Minute, time.Hour)
	must(t, err)
	if now, err := h.create(ended, first, owner{"installation", "chat"}); now != starting || err != nil {
		t.Errorf("while it is made, a second create answers %q, %v", now, err)
	}
	must(t, h.store.setState(first, stopped))
	if now, err := h.resume(ended, first, time.Minute); !errors.Is(err, errNoMemory) {
		t.Errorf("a second wake answers %q, %v", now, err)
	}
}

func TestOnlyASandboxHasASlot(t *testing.T) {
	for text, slot := range map[string]int{"10.200.0.6": 1, "10.200.1.2": 64, "100.101.0.6": 0, "127.0.0.5": 0, "10.201.0.6": 0} {
		if got := slotOf(netip.MustParseAddr(text)); got != slot {
			t.Errorf("%s has slot %d", text, got)
		}
	}
}

func TestStoreKeepsIDsAndSlotsApart(t *testing.T) {
	s, now := testStore(t), time.Now()
	one, err := s.insert(first, owner{"installation", "chat"}, now, time.Minute, time.Hour)
	must(t, err)
	two, err := s.insert(second, owner{"installation", "chat"}, now, time.Minute, time.Hour)
	must(t, err)
	if one.slot == two.slot {
		t.Fatal("two sandboxes share a slot")
	}

	must(t, s.setState(first, deleting))
	if err := s.setState(first, running); !errors.Is(err, errDeleted) {
		t.Fatalf("a start that finished late undid a delete: %v", err)
	}
	must(t, s.markDeleted(first, now))
	must(t, s.remove(first))
	if _, err := s.get(first); !errors.Is(err, errDeleted) {
		t.Fatalf("a deleted ID is forgotten: %v", err)
	}
	// A create may have waited for room since before the delete.
	if r, err := s.insert(first, owner{"installation", "chat"}, now, time.Minute, time.Hour); !errors.Is(err, errDeleted) {
		t.Fatalf("a deleted ID has a sandbox again: %+v %v", r, err)
	}
	if _, err := s.setWorking(first, now, now); !errors.Is(err, errDeleted) {
		t.Fatalf("a resume that comes too late: %v", err)
	}
	if _, err := s.get("never"); !errors.Is(err, errGone) {
		t.Fatalf("an unknown ID is not gone: %v", err)
	}
}

func TestSleepIsRecordedOnlyWhileItsReasonHolds(t *testing.T) {
	now := time.Now()
	for _, test := range []struct {
		name          string
		work, idle    time.Duration
		because       reason
		deleted, want bool
	}{
		{"idle time over", -time.Minute, time.Second, forIdle, false, true},
		{"still idle", -time.Minute, time.Hour, forIdle, false, false},
		{"idle, and room is needed", -time.Minute, time.Hour, forRoom, false, true},
		{"working, and room is needed", time.Minute, 0, forRoom, false, false},
		{"working, but asked to", time.Minute, time.Hour, asked, false, true},
		{"being deleted", -time.Minute, 0, asked, true, false},
	} {
		s := testStore(t)
		_, err := s.insert(first, owner{"installation", "chat"}, now, test.work, test.idle)
		must(t, err)
		must(t, s.setState(first, running))
		if test.deleted {
			must(t, s.setState(first, deleting))
		}
		image, err := s.newImage(first)
		must(t, err)
		asleep, err := s.setAsleep(first, image, "kernel", 1, test.because, now)
		must(t, err)
		if asleep != test.want {
			t.Errorf("%s: asleep is %v", test.name, asleep)
		}
	}
}

func TestAnImageIsUsedOnce(t *testing.T) {
	s, now := testStore(t), time.Now()
	_, err := s.insert(first, owner{"installation", "chat"}, now, 0, 0)
	must(t, err)
	must(t, s.setState(first, running))
	image, err := s.newImage(first)
	must(t, err)
	_, err = s.setAsleep(first, image, "kernel", 1, asked, now)
	must(t, err)
	r, err := s.setStarting(first, now)
	must(t, err)
	if r.usedImage != image || r.nextImage != 0 || r.state != starting {
		t.Errorf("a start: %+v", r)
	}
	// The start failed, and the next one must not find the image again.
	must(t, s.setState(first, stopped))
	if r, err = s.setStarting(first, now); err != nil || r.usedImage != 0 {
		t.Errorf("a second start: %+v %v", r, err)
	}
	if again, err := s.newImage(first); err != nil || again == image {
		t.Errorf("the number %d was given twice: %v", again, err)
	}
	must(t, s.setState(first, deleting))
	if _, err := s.setStarting(first, now); !errors.Is(err, errDeleted) {
		t.Errorf("a deleted sandbox starts: %v", err)
	}
}

// Without the firewall's rules nothing starts. That is no fault of a sandbox, so it keeps its memory for a later try.
func TestAServerThatMayStartNoneUsesNoImage(t *testing.T) {
	t.Setenv("PATH", "") // There is no nft.
	h := &host{config: config{data: t.TempDir(), anyKernel: true}, store: testStore(t), boxes: map[string]*box{}}
	now := time.Now()
	_, err := h.store.insert(first, owner{"installation", "chat"}, now, 0, 0)
	must(t, err)
	must(t, h.store.setState(first, running))
	image, err := h.store.newImage(first)
	must(t, err)
	if asleep, err := h.store.setAsleep(first, image, h.kernel, 1, asked, now); !asleep || err != nil {
		t.Fatalf("not asleep: %v", err)
	}
	if to, err := h.resume(context.Background(), first, time.Minute); err == nil {
		t.Errorf("it is %s", to)
	}
	if r, err := h.store.get(first); err != nil || r.state != stopped || r.nextImage != image {
		t.Errorf("it is %s with image %d, not %d: %v", r.state, r.nextImage, image, err)
	}
	if _, err := h.create(context.Background(), second, owner{"installation", "chat"}); err == nil {
		t.Error("made a sandbox")
	}
	if _, err := h.store.get(second); !errors.Is(err, errGone) {
		t.Errorf("a sandbox that could not start is recorded: %v", err)
	}
}

// fakeSystem stands for the programs of a server whose firewall is there and whose units have the given state. None of them
// starts. The returned function changes the state.
func fakeSystem(t *testing.T, state string) func(state string) {
	dir := t.TempDir()
	set := func(state string) { must(t, os.WriteFile(filepath.Join(dir, "state"), []byte(state), 0o600)) }
	set(state)
	systemctl := fmt.Sprintf("#!/bin/sh\ncase $1 in show) cat %s/state;; start) exit 1;; esac\n", dir)
	for name, script := range map[string]string{"systemctl": systemctl, "nft": "#!/bin/sh\n", "ip": "#!/bin/sh\n"} {
		must(t, os.WriteFile(filepath.Join(dir, name), []byte(script), 0o700))
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	return set
}

// The memory it woke from is up to 8 GB, and no later wake may use it.
func TestAStartThatFailsLeavesNoOldImage(t *testing.T) {
	fakeSystem(t, "inactive")
	for what, end := range map[string]func(*host, *box, record) error{
		"a start that fails": func(h *host, b *box, r record) error {
			must(t, h.store.setState(r.id, starting))
			if err := h.restart(b, r); err == nil {
				t.Error("it started")
			}
			return nil
		},
		"a VM that ends by itself": func(h *host, b *box, r record) error {
			return h.ended(b, r, func() bool { return false })
		},
	} {
		s, p := testServer(t)
		h := s.host.Load()
		h.config.anyKernel = true
		must(t, os.MkdirAll(p.image(1), 0o700))
		r, err := h.store.get(first)
		must(t, err)
		r.usedImage = 1
		must(t, end(h, h.box(first), r))
		if now, err := h.store.get(first); err != nil || now.state != stopped {
			t.Errorf("after %s it is %s: %v", what, now.state, err)
		}
		if _, err := os.Stat(p.image(1)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s leaves its image: %v", what, err)
		}
	}
}

// systemd doesn't end a VM that began during the shutdown, and it would keep the disk busy.
func TestAShutdownEndsAVMThatCannotSleep(t *testing.T) {
	s, p := testServer(t)
	h, dir := s.host.Load(), t.TempDir()
	must(t, os.WriteFile(filepath.Join(dir, "systemctl"), []byte("#!/bin/sh\necho $1 >>"+dir+"/asked\n"), 0o700))
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	h.config.memoryMB = 1 << 30 // More than the disk has room for.
	h.close()
	h.sleepAll()
	if asked, _ := os.ReadFile(filepath.Join(dir, "asked")); !strings.HasPrefix(string(asked), "stop\n") {
		t.Errorf("%s wasn't ended: %q", p.unit(), asked)
	}
}

func TestAnImageStaysWhileItsVMMayRead(t *testing.T) {
	fakeSystem(t, "active")
	s, p := testServer(t)
	h := s.host.Load()
	must(t, os.MkdirAll(p.image(1), 0o700))
	_, err := h.store.setAsleep(first, 1, "another kernel", 0, asked, time.Now())
	must(t, err)
	r, err := h.store.setStarting(first, time.Now())
	must(t, err)
	if err := h.restart(h.box(first), r); err == nil {
		t.Error("it started")
	}
	if _, err := os.Stat(p.image(1)); err != nil {
		t.Errorf("its VM couldn't be ended, and the image is gone: %v", err)
	}
	// A restart keeps the image that the record names.
	if now, err := h.store.get(first); err != nil || now.usedImage != 1 {
		t.Errorf("its VM couldn't be ended, and the record says that it uses image %d: %v", now.usedImage, err)
	}

	// The slot has another VM by now, and this one's end says nothing about it.
	fakeSystem(t, "inactive")
	must(t, h.store.setState(first, running))
	must(t, h.ended(h.box(first), r, func() bool { return true }))
	if now, err := h.store.get(first); err != nil || now.state != running {
		t.Errorf("the end of an earlier VM makes it %s: %v", now.state, err)
	}
}

// A sleep or a copy may hold it for minutes. Meanwhile nothing in it may use a key, and its VM may not go on.
func TestADeleteCountsAtOnce(t *testing.T) {
	fakeSystem(t, "inactive")
	s, p := testServer(t)
	h := s.host.Load()
	must(t, h.setRules(first, rules{"api.test": {"Authorization": planted}}))
	ours, theirs := net.Pipe()
	go func() {
		time.Sleep(time.Second)
		theirs.Close()
	}()
	h.book.open(first, "api.test", ours)
	b := h.box(first)
	must(t, b.acquire(context.Background()))
	waiting, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := h.delete(waiting, first); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("deleted while somebody holds it: %v", err)
	}
	if _, err := ours.Read(make([]byte, 1)); !errors.Is(err, io.ErrClosedPipe) {
		t.Errorf("its connection goes on: %v", err)
	}
	if h.book.find(first, "api.test") != nil {
		t.Error("its rules still count")
	}
	if err := h.setRules(first, rules{}); !errors.Is(err, errDeleted) {
		t.Errorf("it takes new rules: %v", err)
	}
	called := make(chan struct{}, 8)
	listenAs(t, p, p.api(), func(net.Conn) { called <- struct{}{} })
	r, err := h.store.get(first)
	must(t, err)
	if err := h.thaw(p, r); !errors.Is(err, errDeleted) || len(called) > 0 {
		t.Errorf("its VM was asked %d times to go on: %v", len(called), err)
	}
	b.release()
}

// What fails once is done later, without a restart of the service.
func TestWhatWasLeftUndoneIsDoneLater(t *testing.T) {
	cgroups = t.TempDir()
	for what, test := range map[string]struct {
		before, after state
		hasVM         bool
	}{
		"a delete whose VM didn't end":       {deleting, "", true},
		"a delete whose files didn't go":     {deleting, "", false},
		"a sleep whose VM didn't end":        {stopped, stopped, true},
		"a VM that ended and nobody noticed": {running, stopped, false},
		"a sandbox that sleeps":              {stopped, stopped, false},
		"a sandbox that runs":                {running, running, true},
	} {
		s, p := testServer(t)
		h, asked := s.host.Load(), filepath.Join(t.TempDir(), "asked")
		fakeSystem(t, "inactive")
		// The unit's folder goes with its process.
		script := "#!/bin/sh\ncase $1 in show) echo inactive;; stop) echo stop >>" + asked + "; rm -rf " + p.cgroup("") + ";; esac\n"
		must(t, os.WriteFile(filepath.Join(strings.Split(os.Getenv("PATH"), ":")[0], "systemctl"), []byte(script), 0o700))
		if test.hasVM {
			must(t, os.MkdirAll(p.cgroup(""), 0o700))
		}
		must(t, os.MkdirAll(p.dir, 0o700))
		must(t, h.store.setState(first, test.before))
		b := h.box(first)

		// Somebody is still at it.
		must(t, b.acquire(context.Background()))
		must(t, h.settleAgain())
		time.Sleep(50 * time.Millisecond)
		b.release()
		if now, err := h.store.get(first); err != nil || now.state != test.before {
			t.Errorf("%s, and somebody holds it: %s %v", what, now.state, err)
		}

		must(t, h.settleAgain())
		must(t, b.acquire(context.Background()))
		b.release()
		if now, err := h.store.get(first); now.state != test.after || (err != nil) != (test.after == "") {
			t.Errorf("%s: %s %v", what, now.state, err)
		}
		if p.hasVM() && test.before != running || exists(p.dir) == (test.before == deleting) {
			t.Errorf("%s: something is left", what)
		}
		if quiet := test.before == test.after && test.hasVM == (test.after == running); quiet && exists(asked) {
			t.Errorf("%s: its VM was ended", what)
		}
		must(t, os.RemoveAll(p.cgroup("")))
	}

	// After the end of this process has begun, nothing starts.
	s, _ := testServer(t)
	h := s.host.Load()
	fakeSystem(t, "inactive")
	h.closing.Store(true)
	must(t, h.store.setState(first, starting))
	must(t, h.settleAgain())
	must(t, h.box(first).acquire(context.Background()))
	if now, err := h.store.get(first); err != nil || now.state != starting {
		t.Errorf("at the end it was worked on, and is %s: %v", now.state, err)
	}
}

func TestASandboxInSwapHasLongerToFallAsleep(t *testing.T) {
	cgroups = t.TempDir()
	_, p := testServer(t)
	must(t, os.MkdirAll(p.cgroup(""), 0o700))
	for swapped, within := range map[string]time.Duration{"0": 3 * time.Minute, "2147483648": 384 * time.Second, "8589934592": 12 * time.Minute} {
		must(t, os.WriteFile(p.cgroup("memory.swap.current"), []byte(swapped+"\n"), 0o600))
		if now := p.saveWithin(); now != within {
			t.Errorf("%s bytes in swap: %s, not %s", swapped, now, within)
		}
	}
}

// It would be frozen again and again.
func TestASleepForRoomThatFailedIsNotTriedAgainAtOnce(t *testing.T) {
	cgroups = t.TempDir()
	s, _ := testServer(t)
	h := s.host.Load()
	_, err := h.store.db.Exec("UPDATE sandboxes SET working_until = 0")
	must(t, err)
	may := func() bool {
		records, err := h.store.all()
		must(t, err)
		return len(h.idle(records, nil)) == 1
	}
	if !may() {
		t.Fatal("it may not sleep at first")
	}
	h.box(first).calls = 1
	if err := h.sleepNow(first, forRoom); !errors.Is(err, errBusy) || !may() {
		t.Errorf("after a call was under way it may sleep: %t, %v", may(), err)
	}
	h.box(first).calls = 0
	h.config.memoryMB = 1 << 40 // Its image has no room on the disk.
	if err := h.sleepNow(first, forRoom); err == nil || may() {
		t.Errorf("after it failed it may sleep: %t, %v", may(), err)
	}
}

// The kernel says that there is memory while the sandboxes, at their limit, swap. Later, what is still in swap is no
// reason to refuse one.
func TestWhatTheSandboxesSwappedCountsWhileTheyWaitForMemory(t *testing.T) {
	cgroups = t.TempDir()
	before, err := availableMemory()
	must(t, err)
	stat := func(content, swapped string) {
		must(t, os.WriteFile(filepath.Join(cgroups, "memory.stat"), []byte(content), 0o600))
		must(t, os.WriteFile(filepath.Join(cgroups, "memory.swap.current"), []byte(swapped), 0o600))
	}
	stat("anon 0\nfile 1099511627776\nshmem 0\nswapcached 0\n", "0\n")
	if now, err := availableMemory(); err != nil || now < before/2 {
		t.Errorf("%d MB with files alone, and %d without: %v", now>>20, before>>20, err)
	}
	stat("anon 0\nshmem 0\nswapcached 0\n", "1099511627776\n")
	for _, test := range []struct {
		pressure string
		none     bool
	}{{"some avg10=22.12 avg60=9.00 avg300=2.10 total=1\nfull avg10=14.00 avg60=0.00 avg300=0.00 total=1\n", true},
		{"some avg10=0.40 avg60=19.00 avg300=12.10 total=1\nfull avg10=0.10 avg60=14.00 avg300=9.00 total=1\n", false}} {
		must(t, os.WriteFile(filepath.Join(cgroups, "memory.pressure"), []byte(test.pressure), 0o600))
		if now, err := availableMemory(); err != nil || (now == 0) != test.none || !test.none && now < before/2 {
			t.Errorf("%d MB of %d with 1 TB in swap and %q: %v", now>>20, before>>20, test.pressure, err)
		}
	}
	stat("anon 5368709120\nshmem 1073741824\nswapcached 2147483648\n", "3221225472\n")
	if used := uses(memoryStat(cgroups)); used != 7<<30 {
		t.Errorf("they use %d MB, not 7168", used>>20)
	}
}

// Its VM reads an image that the record of a new start wouldn't name any more.
func TestNoStartBeginsWhileAnOldVMIsLeft(t *testing.T) {
	cgroups = t.TempDir()
	fakeSystem(t, "active")
	s, p := testServer(t)
	h := s.host.Load()
	h.config.anyKernel = true
	_, err := h.store.setAsleep(first, 2, h.kernel, 0, asked, time.Now())
	must(t, err)
	must(t, os.MkdirAll(p.cgroup(""), 0o700))
	refused := func(why string) {
		if to, err := h.resume(context.Background(), first, time.Minute); err == nil {
			t.Errorf("%s, and it is %s", why, to)
		}
		if now, err := h.store.get(first); err != nil || now.state != stopped || now.nextImage != 2 {
			t.Errorf("%s, and it is %s with image %d: %v", why, now.state, now.nextImage, err)
		}
	}
	must(t, os.MkdirAll(p.image(1), 0o700))
	must(t, os.MkdirAll(p.image(2), 0o700))
	refused("its VM doesn't end")
	// To make room it loses the image of its next wake, but not the one that its VM reads.
	must(t, h.dropImage(first))
	if !exists(p.image(1)) {
		t.Error("the image that its VM reads is gone")
	}
	_, err = h.store.db.Exec("UPDATE sandboxes SET next_image = 2")
	must(t, err)

	fakeSystem(t, "inactive")
	h.config.countMB = 1 << 40
	refused("there is no room")
	if exists(p.image(1)) || !exists(p.image(2)) {
		t.Error("it doesn't have the image of its next wake, and that alone")
	}
}

// Then it can't be frozen for good, or read an image that nobody keeps.
func TestAVMThatCannotGoOnCountsAsStopped(t *testing.T) {
	fakeSystem(t, "active")
	s, p := testServer(t)
	h := s.host.Load()
	must(t, os.MkdirAll(p.image(1), 0o700))
	r, err := h.store.get(first)
	must(t, err)
	if err := h.thaw(p, r); err == nil {
		t.Error("it went on")
	}
	if now, err := h.store.get(first); err != nil || now.state != stopped || !exists(p.image(1)) {
		t.Errorf("it is %s: %v", now.state, err)
	}
}

// A restart must not leave a VM frozen because systemd was slow to answer.
func TestARestartLooksForAVMThatSystemdSaysNothingAbout(t *testing.T) {
	s, p := testServer(t)
	h := s.host.Load()
	fakeSystem(t, "active")
	must(t, os.WriteFile(filepath.Join(strings.Split(os.Getenv("PATH"), ":")[0], "systemctl"), []byte("#!/bin/sh\nexit 1\n"), 0o700))
	called := make(chan struct{}, 8)
	listenAs(t, p, p.api(), func(net.Conn) { called <- struct{}{} })
	r, err := h.store.get(first)
	must(t, err)
	_ = h.settle(h.box(first), r)
	if len(called) == 0 {
		t.Error("its VM wasn't asked")
	}
}

// A create that waited for room records its sandbox just before the delete writes the ID down.
func TestADeleteFindsWhatACreateJustMade(t *testing.T) {
	fakeSystem(t, "inactive")
	s, _ := testServer(t)
	h := s.host.Load()
	_, err := h.store.db.Exec(`CREATE TRIGGER late BEFORE INSERT ON deleted WHEN NEW.id = '` + second + `' BEGIN
		INSERT INTO sandboxes (id, installation, chat, slot, state, created_at, active_at, started_at, working_until, awake_until, idle_ms)
		SELECT '` + second + `', installation, chat, slot + 1, state, 0, 0, 0, 0, 0, 0 FROM sandboxes WHERE id = '` + first + `'; END`)
	must(t, err)
	must(t, h.delete(context.Background(), second))
	if _, err := h.store.get(second); !errors.Is(err, errDeleted) {
		t.Errorf("it is left behind: %v", err)
	}
}

func TestNothingIsKeptOfASandboxThatIsGone(t *testing.T) {
	fakeSystem(t, "inactive")
	for what, end := range map[string]func(*host, *box, record) error{
		"a delete":                 func(h *host, _ *box, r record) error { return h.delete(context.Background(), r.id) },
		"a create that was undone": func(h *host, b *box, r record) error { return h.undo(b, r) },
		"a restart in the middle of a create": func(h *host, b *box, r record) error {
			r.state = creating
			return h.settle(b, r)
		},
		// It could not be undone before the restart.
		"a restart that undoes a create": func(h *host, b *box, r record) error {
			r.state = deleting
			return h.settle(b, r)
		},
	} {
		s, _ := testServer(t)
		h := s.host.Load()
		must(t, h.setRules(first, rules{"api.test": {"Authorization": planted}}))
		b := h.box(first)
		_, _ = b.console.Write([]byte("its console"))
		chats.Store(first, "its chat")
		log := logInto(t)
		r, err := h.store.get(first)
		must(t, err)
		must(t, end(h, b, r))
		if h.book.find(first, "api.test") != nil {
			t.Errorf("%s leaves the rules", what)
		}
		if text := b.console.tail(1000); text != "" {
			t.Errorf("%s leaves the console: %q", what, text)
		}
		// An ID that was never told to be deleted may be made again, by a caller that waits for this box already.
		if _, kept := h.boxes[first]; kept != (what != "a delete") {
			t.Errorf("after %s the box is kept: %v", what, kept)
		}
		if _, kept := chats.Load(first); kept != (what != "a delete") {
			t.Errorf("after %s the chat is kept: %v", what, kept)
		}
		if what == "a delete" && !strings.Contains(log.String(), `chat="its chat"`) {
			t.Errorf("the line of the delete doesn't name its chat: %s", log)
		}
		if what == "a delete" {
			for _, path := range []string{"", "/ports/3000/"} {
				if got := call(s, "GET", "/v1/sandboxes/"+first+path, nil); got.Code != http.StatusGone || len(h.boxes) != 0 {
					t.Errorf("a look at it%s answers %d and leaves %d boxes", path, got.Code, len(h.boxes))
				}
			}
		}
	}
}

// A deleted sandbox's slot is given away at once, and the next VM there is somebody else's.
func TestAConsoleShowsOnlyItsOwnSandbox(t *testing.T) {
	system := fakeSystem(t, "active")
	s, p := testServer(t)
	h := s.host.Load()
	old, err := h.store.get(first)
	must(t, err)
	b := h.box(first)
	// It finds nobody at the serial port, and looks again a second later.
	h.watch(old)
	time.Sleep(200 * time.Millisecond)

	system("inactive")
	must(t, h.delete(context.Background(), first))
	next, err := h.store.insert(second, owner{"installation", "chat"}, time.Now(), time.Minute, time.Hour)
	must(t, err)
	if next.slot != old.slot {
		t.Fatalf("slot %d is not given again, but %d", old.slot, next.slot)
	}
	must(t, h.store.setState(second, running))
	system("active")
	listenAs(t, p, p.serial(), func(conn net.Conn) { _, _ = io.WriteString(conn, "of the next one") })
	time.Sleep(1500 * time.Millisecond)
	if text := b.console.tail(1000); text != "" {
		t.Errorf("it holds %q", text)
	}
}

// A start that was cut short may have left the network device without an address.
func TestANetworkDeviceThatIsThereIsStillSetUp(t *testing.T) {
	asked := filepath.Join(t.TempDir(), "asked")
	fakeSystem(t, "inactive")
	fake := filepath.Join(strings.Split(os.Getenv("PATH"), ":")[0], "ip")
	must(t, os.WriteFile(fake, []byte("#!/bin/sh\necho $1 $2 $3 >>"+asked+"\n"), 0o700))
	p := config{data: t.TempDir()}.place(1)
	p.tap = "lo" // Every machine has it. What isn't asked of `ip` fails here, because a container can't change its kernel.
	_ = p.makeTap(context.Background())
	if got, _ := os.ReadFile(asked); !strings.HasPrefix(string(got), "address replace 10.200.0.5/30\n") {
		t.Errorf("asked %q", got)
	}
}

func TestNeededMemory(t *testing.T) {
	const gb = 1 << 30
	for _, test := range []struct {
		name        string
		count, held int64
		recent      []start
		want        int64
	}{
		{"nothing else", 3 * gb, 0, nil, 8 * gb},
		{"a wake that held more", 3 * gb, 5 * gb, nil, 10 * gb},
		{"a wake that held less", 3 * gb, gb, nil, 8 * gb},
		{"one that started and uses nothing yet", 3 * gb, 0, []start{{0, 0}}, 11 * gb},
		{"one that uses a part", 3 * gb, 0, []start{{0, 2 * gb}}, 9 * gb},
		{"one that uses more than was counted", 3 * gb, 0, []start{{0, 6 * gb}}, 8 * gb},
		{"one that woke and held more", 3 * gb, 0, []start{{5 * gb, gb}}, 12 * gb},
		{"several at once", 3 * gb, 0, []start{{0, 0}, {0, gb}, {0, 3 * gb}}, 13 * gb},
	} {
		if got := needed(test.count, test.held, test.recent); got != test.want {
			t.Errorf("%s: %d GB, not %d", test.name, got/gb, test.want/gb)
		}
	}
}

func TestStepsWhenMemoryIsShort(t *testing.T) {
	for _, test := range []struct {
		available, clear, sleep     int64
		canClear, falling, haveIdle bool
		want                        step
	}{
		// A newcomer needs 9.
		{9, 9, 9, true, true, true, enough},
		{8, 9, 9, true, true, true, clearing},
		{8, 9, 9, false, true, true, waiting},
		{8, 9, 9, false, true, false, waiting},
		{8, 9, 9, false, false, true, sleepOne},
		{8, 9, 9, false, false, false, full},
		// Sandboxes grow: caches go below 8, and idle ones sleep below 5.
		{8, 8, 5, true, true, true, enough},
		{7, 8, 5, true, true, true, clearing},
		{7, 8, 5, false, true, true, enough},
		{4, 8, 5, true, true, true, clearing},
		{4, 8, 5, false, true, true, waiting},
		{4, 8, 5, false, false, true, sleepOne},
		{4, 8, 5, false, false, false, full},
	} {
		if got := nextStep(test.available, test.clear, test.sleep, test.canClear, test.falling, test.haveIdle); got != test.want {
			t.Errorf("%+v: %s", test, got)
		}
	}
}

// Its memory is free in a moment, so a caller that can wait shouldn't hear that there is none.
func TestRoomIsMadeByASleepThatIsUnderWay(t *testing.T) {
	s, _ := testServer(t)
	h := s.host.Load()
	b := h.box(first)
	var over atomic.Bool
	var need atomic.Int64
	must(t, b.acquire(context.Background()))
	end, _ := b.quiet(asked)
	need.Store(1 << 60)
	made := make(chan bool)
	begin := func() {
		go func() {
			ok, err := h.makeRoom(over.Load, false, func() (int64, int64, error) { return need.Load(), need.Load(), nil })
			if err != nil {
				t.Error(err)
			}
			made <- ok
		}()
	}
	begin()
	select {
	case ok := <-made:
		t.Fatalf("it didn't wait for the sleep, and says %v", ok)
	case <-time.After(200 * time.Millisecond):
	}
	// The sleep gives the memory back.
	need.Store(0)
	end()
	if !<-made {
		t.Error("the sleep ended, and there is no room")
	}
	need.Store(1 << 60)
	end, _ = b.quiet(recovery)
	begin()
	select {
	case ok := <-made:
		if ok {
			t.Error("there is no room")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("it waits for a restart to look at a sandbox, which frees nothing")
	}
	end()
	// A caller that goes away doesn't wait for it.
	end, _ = b.quiet(asked)
	over.Store(true)
	begin()
	if <-made {
		t.Error("room was made for nobody")
	}
	end()
	b.release()
}

func TestCallsAndSleepExcludeEachOther(t *testing.T) {
	c := config{data: t.TempDir()}
	h := &host{config: c, store: testStore(t), book: newRuleBook(nil), boxes: map[string]*box{}}
	_, err := h.store.insert(first, owner{"installation", "chat"}, time.Now(), 0, 0)
	must(t, err)
	must(t, h.store.setState(first, running))

	_, done, err := h.use(first)
	must(t, err)
	b := h.box(first)
	if _, ok := b.quiet(forIdle); ok {
		t.Error("a sleep began during a call")
	}
	done()
	done()
	end, ok := b.quiet(forIdle)
	if !ok {
		t.Fatal("a call that ended still holds the sandbox")
	}
	if _, _, err := h.use(first); !errors.Is(err, errPaused) {
		t.Errorf("a call began during a sleep: %v", err)
	}
	if to, err := h.inspect(first); to != stopped || err != nil {
		t.Errorf("a sandbox that falls asleep, and refuses calls, is %s: %v", to, err)
	}
	waiting, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	// The sleeper holds the sandbox. A resume that can't wait any longer must not say that it runs.
	must(t, b.acquire(context.Background()))
	if to, err := h.create(waiting, first, owner{"installation", "chat"}); to != stopped || err != nil {
		t.Errorf("made again while it falls asleep, it is %s: %v", to, err)
	}
	if to, err := h.resume(waiting, first, time.Minute); to != starting || err != nil {
		t.Errorf("a frozen sandbox is %s: %v", to, err)
	}
	end()
	// One that was asked for doesn't give up, so a resume that hears "starting" would wait for nothing.
	end, _ = b.quiet(asked)
	if to, err := h.resume(waiting, first, time.Minute); to != stopped || err != nil {
		t.Errorf("one that was told to sleep is %s: %v", to, err)
	}
	b.release()
	end()
	if to, err := h.resume(context.Background(), first, time.Minute); to != running || err != nil {
		t.Errorf("after the sleep it is %s: %v", to, err)
	}
	if !b.settle(context.Background()) || b.calls != 0 {
		t.Error("the sleep never ended")
	}
}

// listenAs answers on a socket as the VM's process does, which runs as the sandbox's user.
func listenAs(t *testing.T, p place, socket string, answer func(net.Conn)) {
	must(t, os.MkdirAll(filepath.Dir(p.dir), 0o711))
	must(t, os.MkdirAll(p.dir, 0o700))
	must(t, os.Chown(p.dir, p.uid, p.uid))
	listening := make(chan net.Listener)
	go func() {
		defer close(listening)
		// Only for this thread, which ends with this function.
		runtime.LockOSThread()
		if _, _, failed := syscall.RawSyscall(syscall.SYS_SETRESUID, ^uintptr(0), uintptr(p.uid), ^uintptr(0)); failed != 0 {
			t.Error(failed)
			return
		}
		listener, err := net.Listen("unix", socket)
		if err != nil {
			t.Error(err)
			return
		}
		listening <- listener
	}()
	listener := <-listening
	if listener == nil {
		t.FailNow()
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				answer(conn)
			}()
		}
	}()
}

// fakeGuest answers as Cloud Hypervisor's socket and the helper behind it do.
func fakeGuest(t *testing.T, p place, answer func(call guestCall, conn net.Conn, reader *bufio.Reader)) {
	listenAs(t, p, p.vsock(), func(conn net.Conn) {
		reader := bufio.NewReader(conn)
		if line, _ := reader.ReadString('\n'); line != "CONNECT 1024\n" {
			return
		}
		_, _ = io.WriteString(conn, "OK 1\n")
		line, _ := reader.ReadBytes('\n')
		var call guestCall
		if json.Unmarshal(line, &call) == nil {
			answer(call, conn, reader)
		}
	})
}

func testServer(t *testing.T) (*server, place) {
	// Unix socket paths are short, and macOS and CI put temporary folders deep.
	dir, err := os.MkdirTemp("/tmp", "cswe")
	must(t, err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	must(t, os.Chmod(dir, 0o711))
	c := config{data: dir}
	h := &host{config: c, store: testStore(t), book: newRuleBook(map[string]rules{}), boxes: map[string]*box{}}
	r, err := h.store.insert(first, owner{"installation", "chat"}, time.Now(), time.Minute, time.Hour)
	must(t, err)
	must(t, h.store.setState(first, running))
	s := newServer(c, testToken)
	s.host.Store(h)
	return s, c.place(r.slot)
}

func call(s *server, method, path string, body io.Reader) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, body)
	request.Header.Set("Authorization", "Bearer "+testToken)
	response := httptest.NewRecorder()
	s.ServeHTTP(response, request)
	return response
}

func TestRefusals(t *testing.T) {
	s, _ := testServer(t)
	h := s.host.Load()
	_, err := h.store.insert(second, owner{"installation", "chat"}, time.Now(), time.Minute, time.Hour)
	must(t, err)
	must(t, h.store.setState(second, stopped))
	unknown := "00000000-0000-4000-8000-000000000009"

	for _, test := range []struct {
		method, path, body string
		status             int
	}{
		{"GET", "/v1/sandboxes/" + unknown, "", 404},
		{"GET", "/v1/sandboxes/not-an-id", "", 400},
		{"GET", "/v1/sandboxes", "", 400},
		{"GET", "/v1/sandboxes/" + second + "/file?path=a", "", 409},
		{"POST", "/v1/sandboxes/" + second + "/commands", `{"command":"true"}`, 409},
		{"POST", "/v1/sandboxes/" + second + "/renew", `{"idleSeconds":60}`, 409},
		{"POST", "/v1/sandboxes/" + first + "/renew", `{"idleSeconds":0}`, 400},
		// The source of a copy must be awake, and another sandbox.
		{"POST", "/v1/sandboxes/" + second + "/copies", `{"id":"` + unknown + `","installationId":"installation","chat":"` + first + `"}`, 409},
		{"POST", "/v1/sandboxes/" + first + "/copies", `{"id":"` + first + `","installationId":"installation","chat":"` + first + `"}`, 400},
		{"GET", "/v1/sandboxes/" + second + "/ports/3000/", "", 409},
		{"GET", "/v1/sandboxes/" + first + "/ports/70000/", "", 400},
		{"PUT", "/v1/sandboxes/" + first + "/file?path=a&maxBytes=2", "abc", 413},
		// Deleting what never existed succeeds, and a create that arrives after it makes nothing.
		{"DELETE", "/v1/sandboxes/" + unknown, "", 200},
		{"PUT", "/v1/sandboxes/" + unknown, `{"installationId":"installation","chat":"` + first + `"}`, 410},
	} {
		if got := call(s, test.method, test.path, strings.NewReader(test.body)); got.Code != test.status {
			t.Errorf("%s %s: %d %s, not %d", test.method, test.path, got.Code, got.Body, test.status)
		}
	}

	request := httptest.NewRequest("GET", "/v1/health", nil)
	request.Header.Set("Authorization", "Bearer "+testToken+"x")
	response := httptest.NewRecorder()
	s.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Errorf("a wrong token got %d", response.Code)
	}

	s.host.Store(nil)
	if got := call(s, "GET", "/v1/sandboxes/"+first, nil); got.Code != http.StatusLocked {
		t.Errorf("a locked disk answers %d", got.Code)
	}
}

func TestFilesAreBytes(t *testing.T) {
	s, p := testServer(t)
	content := make([]byte, 300_000)
	for i := range content {
		content[i] = byte(i)
	}
	saved := make(chan []byte, 1)
	fakeGuest(t, p, func(call guestCall, conn net.Conn, reader *bufio.Reader) {
		switch call.Op {
		case "write":
			got := make([]byte, *call.Length)
			_, _ = io.ReadFull(reader, got)
			saved <- got
			_, _ = io.WriteString(conn, `{"ok":true}`+"\n")
		case "read":
			if call.Path == "missing" {
				_, _ = io.WriteString(conn, `{"ok":false,"error":"not_found","message":""}`+"\n")
				return
			}
			_, _ = io.WriteString(conn, `{"ok":true,"length":300000}`+"\n")
			_, _ = conn.Write(content)
		}
	})
	if got := call(s, "PUT", "/v1/sandboxes/"+first+"/file?path=a", bytes.NewReader(content)); got.Code != 200 || !bytes.Equal(<-saved, content) {
		t.Errorf("write: %d %s", got.Code, got.Body)
	}
	if got := call(s, "GET", "/v1/sandboxes/"+first+"/file?path=a", nil); got.Code != 200 || !bytes.Equal(got.Body.Bytes(), content) {
		t.Errorf("read: %d", got.Code)
	}
	if got := call(s, "GET", "/v1/sandboxes/"+first+"/file?path=missing", nil); got.Code != 404 {
		t.Errorf("a missing file: %d", got.Code)
	}
}

// A command that the helper may have started is never sent again, whatever happens to the answer.
// The agent is root in its VM, so what answers there may be a program of its own.
func TestAnAnswerCantBeLongerThanAsked(t *testing.T) {
	s, p := testServer(t)
	fakeGuest(t, p, func(_ guestCall, conn net.Conn, _ *bufio.Reader) {
		fmt.Fprintf(conn, "{\"ok\":true,\"length\":100}\n%s", strings.Repeat("x", 100))
	})
	if got := call(s, "GET", "/v1/sandboxes/"+first+"/file?path=a&maxBytes=10", nil); got.Code != http.StatusRequestEntityTooLarge {
		t.Errorf("answered %d with %d bytes", got.Code, got.Body.Len())
	}
}

func TestCommandIsSentOnce(t *testing.T) {
	s, p := testServer(t)
	calls := make(chan string, 8)
	fakeGuest(t, p, func(call guestCall, conn net.Conn, _ *bufio.Reader) {
		calls <- call.Command
		if call.Command == "answered" {
			_, _ = io.WriteString(conn, `{"ok":true,"pid":1}`+"\n"+`{"ended":true,"exitCode":0}`+"\n")
		}
	})
	if got := call(s, "POST", "/v1/sandboxes/"+first+"/commands", strings.NewReader(`{"command":"cut off"}`)); got.Code != http.StatusBadGateway {
		t.Errorf("no answer: %d %s", got.Code, got.Body)
	}
	got := call(s, "POST", "/v1/sandboxes/"+first+"/commands", strings.NewReader(`{"command":"answered"}`))
	if got.Body.String() != "{\"started\":true}\n{\"ended\":true}\n" {
		t.Errorf("answered: %s", got.Body)
	}
	if len(calls) != 2 {
		t.Errorf("the helper was called %d times for 2 commands", len(calls))
	}
}

func TestCleaning(t *testing.T) {
	now := time.Now()
	asleep := func(id string, days int, image int) record {
		return record{id: id, state: stopped, activeAt: now.AddDate(0, 0, -days), nextImage: image}
	}
	awake := record{id: "awake", state: running, activeAt: now.AddDate(0, 0, -90)}
	died := record{id: "died", state: stopped, activeAt: now.Add(-time.Hour), awakeUntil: now.Add(time.Minute)}
	for _, test := range []struct {
		what       string
		records    []record
		nearlyFull bool
		id         string
		drop       leftover
	}{
		{"there is room", []record{awake, asleep("a", 90, 1)}, false, "", nothing},
		{"nearly full, so the oldest image goes", []record{awake, asleep("a", 3, 0), asleep("b", 1, 4), asleep("c", 2, 7)}, true, "c", itsImage},
		{"no image is left, so the oldest sandbox goes", []record{awake, asleep("a", 3, 0), asleep("b", 1, 0)}, true, "a", itself},
		{"what is awake stays", []record{awake}, true, "", nothing},
		{"what died in the middle of its work stays", []record{died}, true, "", nothing},
	} {
		if r, drop := nextToClean(test.records, now, test.nearlyFull); r.id != test.id || drop != test.drop {
			t.Errorf("%s: %s of %q", test.what, drop, r.id)
		}
	}

	const gb = 1 << 30
	c := config{memoryMB: 8192}
	for _, test := range []struct {
		disk space
		want bool
	}{
		{space{160 * gb, 1000 * gb}, false},
		{space{140 * gb, 1000 * gb}, true},
		// Here a sandbox can't sleep any more long before 15% are left.
		{space{37 * gb, 100 * gb}, false},
		{space{35 * gb, 100 * gb}, true},
	} {
		if got := c.nearlyFull(test.disk); got != test.want {
			t.Errorf("%d of %d GB free: nearly full is %v", test.disk.free/gb, test.disk.total/gb, got)
		}
	}

	s := testStore(t)
	r, err := s.insert(first, owner{"installation", "chat"}, now, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.setState(first, stopped); err != nil {
		t.Fatal(err)
	}
	if _, err := s.setWorking(first, now.Add(time.Second), now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if gone, err := s.deleteUnused(first, r.activeAt, now); err != nil || gone {
		t.Errorf("deleted one that was just used: %v", err)
	}
	if gone, err := s.deleteUnused(first, now.Add(time.Second), now); err != nil || !gone {
		t.Errorf("not deleted: %v", err)
	}
}

func TestPorts(t *testing.T) {
	s, p := testServer(t)
	seen := make(chan *http.Request, 1)
	fakeGuest(t, p, func(call guestCall, conn net.Conn, reader *bufio.Reader) {
		if call.Port != 3000 && call.Port != 3002 && call.Port != 3003 {
			fmt.Fprintln(conn, `{"ok":false,"error":"not_found","message":""}`)
			return
		}
		fmt.Fprintln(conn, `{"ok":true}`)
		request, err := http.ReadRequest(reader)
		if err != nil {
			t.Error(err)
			return
		}
		if call.Port == 3002 {
			fmt.Fprintf(conn, "HTTP/1.1 200 OK\r\nX-Large: %s\r\nContent-Length: 0\r\n\r\n", strings.Repeat("x", 2*maxHeaders))
			return
		}
		if call.Port == 3003 {
			fmt.Fprint(conn, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nno length\r\n")
			return
		}
		seen <- request
		fmt.Fprint(conn, "HTTP/1.1 201 Created\r\nContent-Length: 5\r\n\r\nhello")
	})

	request := httptest.NewRequest("POST", "/v1/sandboxes/"+first+"/ports/3000/a%2Fb//../c?q=1;2", strings.NewReader("body"))
	request.Header.Set("Authorization", "Bearer "+testToken)
	request.Header.Set("Tailscale-User-Login", "somebody")
	got := httptest.NewRecorder()
	s.ServeHTTP(got, request)
	if got.Code != http.StatusCreated || got.Body.String() != "hello" {
		t.Errorf("answered %d %q", got.Code, got.Body)
	}
	request = <-seen
	if request.RequestURI != "/a%2Fb//../c?q=1;2" || request.Host != "localhost:3000" || request.Method != "POST" {
		t.Errorf("%s %s to %s", request.Method, request.RequestURI, request.Host)
	}
	if request.Header.Get("Authorization") != "" {
		t.Error("the server's token reached the sandbox")
	}
	if request.Header.Get("Tailscale-User-Login") != "" {
		t.Error("the sandbox learns who called")
	}
	if got := call(s, "GET", "/v1/sandboxes/"+first+"/ports/3001/", nil); got.Code != http.StatusNotFound {
		t.Errorf("a port nobody listens on answers %d", got.Code)
	}
	if got := call(s, "GET", "/v1/sandboxes/"+first+"/ports/3002/", nil); got.Code != http.StatusBadGateway {
		t.Errorf("headers without an end are answered with %d", got.Code)
	}
	var logged bytes.Buffer
	log.SetOutput(&logged)
	defer log.SetOutput(os.Stderr)
	call(s, "GET", "/v1/sandboxes/"+first+"/ports/3003/", nil)
	if logged.Len() > 0 {
		t.Errorf("a program in the sandbox had this logged: %s", &logged)
	}
}

// The description that a VM's process left in its image counts for nothing.
func TestAnImageIsStartedAsItsVMWas(t *testing.T) {
	p := place{uid: os.Getuid(), dir: t.TempDir()}
	config := filepath.Join(p.image(1), "config.json")
	must(t, os.Mkdir(p.image(1), 0o700))
	must(t, os.WriteFile(config, []byte(`{"landlock_enable":false}`), 0o600))
	vm, err := toWake(`{"landlock_enable":true,"memory":{"size":8589934592,"shared":true}}`)
	must(t, err)
	must(t, p.describe(1, vm))
	got, err := os.ReadFile(config)
	must(t, err)
	if want := `{"landlock_enable":true,"memory":{"shared":false,"size":8589934592}}`; string(got) != want {
		t.Fatalf("got %s, want %s", got, want)
	}
	if _, err := toWake(""); err == nil {
		t.Fatal("a VM that never booted has an image")
	}
}

// A VM's process owns its folder, and could swap an image for a link while root works on it.
func TestAnImageThatIsALinkLeadsNowhere(t *testing.T) {
	p, outside := place{uid: os.Getuid(), dir: t.TempDir()}, t.TempDir()
	config := filepath.Join(outside, "config.json")
	content := []byte("outside")
	must(t, os.WriteFile(config, content, 0o600))
	must(t, os.Symlink(outside, p.image(1)))
	if p.describe(1, []byte("{}")) == nil {
		t.Error("changed a file outside the folder")
	}
	if p.flushImage(1) == nil || p.flush(filepath.Join(p.image(1), "config.json")) == nil {
		t.Error("opened a file outside the folder")
	}
	_ = remove(p.image(1))
	if _, err := os.Lstat(p.image(1)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("the link is still there")
	}
	got, err := os.ReadFile(config)
	must(t, err)
	if !bytes.Equal(got, content) {
		t.Fatalf("the file outside holds %q", got)
	}
}

// A copy of a disk is tried again when the first one took too long.
func TestANewFileReplacesWhatIsThere(t *testing.T) {
	path, outside := filepath.Join(t.TempDir(), "disk"), filepath.Join(t.TempDir(), "file")
	must(t, os.WriteFile(outside, []byte("outside"), 0o600))
	must(t, os.Symlink(outside, path))
	for _, content := range []string{"first", "2nd"} {
		file, err := create(path)
		must(t, err)
		_, err = file.WriteString(content)
		must(t, errors.Join(err, file.Close()))
		got, err := os.ReadFile(path)
		must(t, err)
		if string(got) != content {
			t.Errorf("got %q, not %q", got, content)
		}
	}
	if got, _ := os.ReadFile(outside); string(got) != "outside" {
		t.Errorf("the file outside holds %q", got)
	}
}

func TestASocketMustBeTheSandboxsOwn(t *testing.T) {
	_, own := testServer(t)
	other := config{data: filepath.Dir(filepath.Dir(own.dir))}.place(2)
	fakeGuest(t, other, func(call guestCall, conn net.Conn, _ *bufio.Reader) {
		t.Errorf("another sandbox was asked to %s", call.Op)
	})
	must(t, os.MkdirAll(own.dir, 0o700))
	for _, socket := range []string{own.api(), own.vsock(), own.serial()} {
		must(t, os.Symlink(other.vsock(), socket))
		if conn, err := own.dial(context.Background(), socket); err == nil {
			conn.Close()
			t.Errorf("%s led to another sandbox", filepath.Base(socket))
		}
	}
	if _, err := own.ask(context.Background(), time.Second, guestCall{Op: "sync"}, nil); err == nil {
		t.Error("another sandbox answered")
	}
}

// What a VM's process says is kept in memory, so none of it may go on for ever.
func TestAnswersHaveAnEnd(t *testing.T) {
	_, p := testServer(t)
	endless := func(start string) func(net.Conn) {
		return func(conn net.Conn) {
			_, _ = io.WriteString(conn, start)
			sent, _ := io.Copy(conn, io.LimitReader(zeros{}, 256<<20))
			if sent == 256<<20 {
				t.Errorf("after %q it read everything", start)
			}
		}
	}
	listenAs(t, p, p.vsock(), endless("OK "))
	listenAs(t, p, p.api(), endless("HTTP/1.1 200 OK\r\n\r\n"))
	if _, err := p.dialGuest(context.Background(), guestPort); err == nil {
		t.Error("took a line without an end")
	}
	if _, err := p.vmState(context.Background()); err == nil {
		t.Error("took an answer without an end")
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { return len(p), nil }

// Everything that frees space begins with a change of the database.
func TestAFullDiskCanBeEmptied(t *testing.T) {
	// A small disk of its own (test.sh).
	dir, err := os.MkdirTemp("/dev/shm", "cswe")
	must(t, err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "host.db")
	s, err := openStore(path)
	must(t, err)
	defer s.db.Close()
	now := time.Now()
	for _, id := range []string{first, second} {
		_, err = s.insert(id, owner{"installation", "chat"}, now, time.Minute, time.Hour)
		must(t, err)
		must(t, s.setState(id, running))
	}
	filler, err := os.Create(filepath.Join(dir, "filler"))
	must(t, err)
	defer filler.Close()
	fill := func() {
		_, err := filler.Seek(0, io.SeekEnd)
		must(t, err)
		for size := 1 << 20; size >= 4096; size /= 2 {
			for err == nil {
				_, err = filler.Write(make([]byte, size))
				err = errors.Join(err, filler.Sync())
			}
			if !errors.Is(err, syscall.ENOSPC) {
				t.Fatal(err)
			}
			err = nil
		}
	}
	for _, id := range []string{first, second} {
		fill()
		must(t, s.markDeleted(id, now))
		must(t, s.setState(id, deleting))
		// Its files go, and then its record.
		end, err := filler.Seek(-1<<20, io.SeekEnd)
		must(t, errors.Join(err, filler.Truncate(end)))
		must(t, s.remove(id))
	}
	// A change of a rule empties the log, and what still writes would take any space that this gave back.
	third := "00000000-0000-4000-8000-000000000003"
	_, err = s.insert(third, owner{"installation", "chat"}, now, time.Minute, time.Hour)
	must(t, err)
	fill()
	for range 3 {
		must(t, s.setRules(third, rules{"api.test": {"Authorization": "planted"}}))
		if stat, err := os.Stat(path + "-wal"); err != nil || stat.Sys().(*syscall.Stat_t).Blocks*512 < logBytes {
			t.Fatalf("the log gave its space back: %v", err)
		}
		fill()
	}
	must(t, s.markDeleted(third, now))
}

// After a crash, a full disk has no room for a file that SQLite makes anew at every start.
func TestTheDatabaseIsItsFileAndItsLog(t *testing.T) {
	path := filepath.Join(t.TempDir(), "host.db")
	for range 2 {
		s, err := openStore(path)
		must(t, err)
		_, err = s.all()
		must(t, err)
		if exists(path+"-shm") || !exists(path+"-wal") {
			t.Error("it has other files")
		}
		must(t, s.db.Close())
	}
}

// cutOff is a file on a disk that loses power before a sync ends. By then it has what was written further back, and not the
// beginning.
type cutOff struct {
	content []byte
	writes  func()
	syncs   int
}

func (f *cutOff) WriteAt(p []byte, at int64) (int, error) {
	const late = 64 << 10
	if from := max(at, late); from < at+int64(len(p)) {
		copy(f.content[from:], p[from-at:])
	}
	f.writes = func() { copy(f.content[at:], p) }
	return len(p), nil
}

func (f *cutOff) Sync() error {
	if f.syncs--; f.syncs < 0 {
		return errors.New("no power")
	}
	f.writes()
	return nil
}

func TestAPowerCutWhileTheLogIsEmptiedLosesNothing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "host.db")
	s, err := openStore(path)
	must(t, err)
	defer s.db.Close()
	_, err = s.insert(first, owner{"installation", "chat"}, time.Now(), time.Minute, time.Hour)
	must(t, err)
	newest := time.UnixMilli(0)
	for range 40 {
		newest = newest.Add(time.Minute)
		_, err = s.setWorking(first, time.Now(), newest)
		must(t, err)
	}
	log, err := os.ReadFile(path + "-wal")
	must(t, err)
	must(t, s.forget())
	content, err := os.ReadFile(path)
	must(t, err)
	for syncs := range 3 {
		file := &cutOff{content: bytes.Clone(log), syncs: syncs}
		if err := wipe(file, int64(len(log))); (err == nil) != (syncs == 2) {
			t.Fatalf("after %d syncs: %v", syncs, err)
		}
		crashed := filepath.Join(t.TempDir(), "host.db")
		must(t, os.WriteFile(crashed, content, 0o600))
		must(t, os.WriteFile(crashed+"-wal", file.content, 0o600))
		after, err := openStore(crashed)
		must(t, err)
		if r, err := after.get(first); err != nil || !r.workingUntil.Equal(newest) {
			t.Errorf("without power after %d syncs it has %v and not %v: %v", syncs, r.workingUntil, newest, err)
		}
		must(t, after.db.Close())
	}
}

func TestOldRulesAreGoneFromTheDisk(t *testing.T) {
	path := filepath.Join(t.TempDir(), "host.db")
	s, err := openStore(path)
	must(t, err)
	defer s.db.Close()
	_, err = s.insert(first, owner{"installation", first}, time.Now(), time.Minute, time.Hour)
	must(t, err)
	written := func() (times int) {
		for _, file := range []string{path, path + "-wal"} {
			content, err := os.ReadFile(file)
			must(t, err)
			times += bytes.Count(content, []byte("planted"))
		}
		return times
	}
	must(t, s.setRules(first, rules{"api.test": {"Authorization": "planted"}}))
	if written() == 0 {
		t.Fatal("the search doesn't find a rule that is there")
	}
	must(t, s.setRules(first, rules{}))
	if n := written(); n != 0 {
		t.Errorf("a rule that was removed is there %d times", n)
	}
	// The log begins anew after a while, and what was written before stays behind what is written then.
	must(t, s.setRules(first, rules{"api.test": {"Authorization": "planted"}}))
	for range 20 {
		_, err = s.newImage(first)
		must(t, err)
	}
	must(t, s.checkpoint())
	before, err := os.Stat(path + "-wal")
	must(t, err)
	_, err = s.newImage(first)
	must(t, err)
	if after, err := os.Stat(path + "-wal"); err != nil || after.Size() != before.Size() || written() < 20 {
		t.Fatalf("the log didn't begin anew: %v", err)
	}
	must(t, s.setRules(first, rules{}))
	if n := written(); n != 0 {
		t.Errorf("a rule from before the log began anew is there %d times", n)
	}
	must(t, s.setRules(first, rules{"api.test": {"Authorization": "planted"}}))
	must(t, s.remove(first))
	if n := written(); n != 0 {
		t.Errorf("a rule of a deleted sandbox is there %d times", n)
	}

	// What is written after the log was emptied is found after a crash, which leaves the files as they are.
	_, err = s.insert(second, owner{"installation", "chat"}, time.Now(), time.Minute, time.Hour)
	must(t, err)
	crashed := filepath.Join(t.TempDir(), "host.db")
	for _, end := range []string{"", "-wal"} {
		content, err := os.ReadFile(path + end)
		must(t, err)
		must(t, os.WriteFile(crashed+end, content, 0o600))
	}
	after, err := openStore(crashed)
	must(t, err)
	defer after.db.Close()
	if r, err := after.get(second); err != nil || r.state != creating {
		t.Errorf("after a crash it is %q: %v", r.state, err)
	}
}
