package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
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

func TestStoreKeepsIDsAndSlotsApart(t *testing.T) {
	s, now := testStore(t), time.Now()
	one, err := s.insert(first, "installation", now, time.Minute)
	must(t, err)
	two, err := s.insert(second, "installation", now, time.Minute)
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
	if _, err := s.get("never"); !errors.Is(err, errGone) {
		t.Fatalf("an unknown ID is not gone: %v", err)
	}
}

// fakeGuest answers as Cloud Hypervisor's socket and the helper behind it do.
func fakeGuest(t *testing.T, p place, answer func(call guestCall, conn net.Conn, reader *bufio.Reader)) {
	must(t, os.MkdirAll(p.dir, 0o700))
	listener, err := net.Listen("unix", p.vsock())
	must(t, err)
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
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
			}()
		}
	}()
}

func testServer(t *testing.T) (*server, place) {
	// Unix socket paths are short, and macOS and CI put temporary folders deep.
	dir, err := os.MkdirTemp("/tmp", "cswe")
	must(t, err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	c := config{data: dir}
	h := &host{config: c, store: testStore(t), book: newRuleBook(map[string]rules{}), boxes: map[string]*box{}}
	r, err := h.store.insert(first, "installation", time.Now(), time.Minute)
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
	_, err := h.store.insert(second, "installation", time.Now(), time.Minute)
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
		{"PUT", "/v1/sandboxes/" + first + "/file?path=a&maxBytes=2", "abc", 413},
		// Deleting what never existed succeeds, and a create that arrives after it makes nothing.
		{"DELETE", "/v1/sandboxes/" + unknown, "", 200},
		{"PUT", "/v1/sandboxes/" + unknown, `{"installationId":"installation"}`, 410},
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
