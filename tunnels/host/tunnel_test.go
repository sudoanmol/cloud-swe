package main

import (
	"bufio"
	"cmp"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func newKey(t *testing.T) ssh.Signer {
	_, private, err := ed25519.GenerateKey(rand.Reader)
	must(t, err)
	key, err := ssh.NewSignerFromKey(private)
	must(t, err)
	return key
}

// A machine is a sandbox's SSH server, as far as a tunnel uses one.
type machine struct {
	t        *testing.T
	address  string
	hostKey  ssh.Signer
	listener net.Listener

	mu   sync.Mutex
	conn *ssh.ServerConn
	// What the sandbox was told, and what else was asked of it.
	told  []told
	asked []string
	// Whether its helper is there. Being told starts it.
	helper bool
	calls  []guestCall
	// What it does instead of what it is told, and whether its helper refuses to write.
	odd     func(ssh.Channel)
	refuses bool
	// Whether it leaves every call to its helper without an answer.
	silent bool
	// What a command printed, instead of "out".
	prints string
}

type told struct {
	Port  uint32   `json:"port"`
	Hosts []string `json:"hosts"`
}

func newMachine(t *testing.T) *machine {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	must(t, err)
	m := &machine{t: t, address: listener.Addr().String(), hostKey: newKey(t), listener: listener}
	t.Cleanup(func() {
		listener.Close()
		m.cut()
	})
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go m.serve(conn)
		}
	}()
	return m
}

func (m *machine) serve(conn net.Conn) {
	config := &ssh.ServerConfig{PublicKeyCallback: func(ssh.ConnMetadata, ssh.PublicKey) (*ssh.Permissions, error) { return nil, nil }}
	config.AddHostKey(m.hostKey)
	server, offered, requests, err := ssh.NewServerConn(conn, config)
	if err != nil {
		return
	}
	m.mu.Lock()
	m.conn = server
	m.mu.Unlock()
	go func() {
		for r := range requests {
			m.ask(r.Type)
			_ = r.Reply(r.Type == "tcpip-forward" || r.Type == "keepalive@openssh.com", nil)
		}
	}()
	for one := range offered {
		m.ask(one.ChannelType())
		toHelper := one.ChannelType() != "session"
		m.mu.Lock()
		gone, silent := !m.helper, m.silent
		m.mu.Unlock()
		if toHelper && silent {
			continue
		}
		if toHelper && gone {
			_ = one.Reject(ssh.ConnectionFailed, planted)
			continue
		}
		channel, requests, err := one.Accept()
		if err != nil {
			return
		}
		if one.ChannelType() == "session" {
			go m.session(channel, requests)
		} else {
			go ssh.DiscardRequests(requests)
			go m.help(channel)
		}
	}
}

func (m *machine) ask(what string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if what != "keepalive@openssh.com" {
		m.asked = append(m.asked, what)
	}
}

func (m *machine) session(channel ssh.Channel, requests <-chan *ssh.Request) {
	defer channel.Close()
	for r := range requests {
		var run struct{ Command string }
		_ = ssh.Unmarshal(r.Payload, &run)
		_ = r.Reply(true, nil)
		if r.Type != "exec" || run.Command != upCommand {
			m.t.Errorf("a session asks for %s %q", r.Type, run.Command)
			return
		}
		m.mu.Lock()
		odd := m.odd
		m.mu.Unlock()
		if odd != nil {
			go ssh.DiscardRequests(requests)
			odd(channel)
			return
		}
		// What a shell prints first is no part of the answer.
		_, _ = io.WriteString(channel, "hello\n\nready\n")
		var line told
		if err := json.NewDecoder(channel).Decode(&line); err != nil {
			m.t.Error(err)
		}
		m.mu.Lock()
		m.told, m.helper = append(m.told, line), true
		m.mu.Unlock()
		_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
		return
	}
}

// help answers one call as the helper does.
func (m *machine) help(channel ssh.Channel) {
	defer channel.Close()
	reader := bufio.NewReader(channel)
	line, _ := reader.ReadBytes('\n')
	var call guestCall
	if json.Unmarshal(line, &call) != nil {
		return
	}
	m.mu.Lock()
	m.calls = append(m.calls, call)
	m.mu.Unlock()
	switch call.Op {
	case "write":
		if m.refuses {
			_, _ = io.WriteString(channel, `{"ok":false,"error":"invalid","message":"no"}`+"\n")
			return
		}
		n, _ := io.CopyN(io.Discard, reader, *call.Length)
		if n == *call.Length {
			_, _ = io.WriteString(channel, `{"ok":true}`+"\n")
		}
	case "read":
		_, _ = io.WriteString(channel, `{"ok":true,"length":5}`+"\nhello")
	case "start":
		_, _ = io.WriteString(channel, `{"ok":true}`+"\n"+`{"ended":true}`+"\n")
	case "exec":
		answer, _ := json.Marshal(object{"ok": true, "exitCode": 3, "stdout": cmp.Or(m.prints, "out")})
		_, _ = channel.Write(append(answer, '\n'))
	case "mkdir": // Says nothing, and stays.
		_, _ = io.Copy(io.Discard, reader)
	}
}

// cut breaks its connection.
func (m *machine) cut() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.conn != nil {
		m.conn.Close()
	}
}

func (m *machine) lastTold() (last told, times int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.told) == 0 {
		return told{}, 0
	}
	return m.told[len(m.told)-1], len(m.told)
}

// dial is a connection of a program in the sandbox to a host with a rule, as the SSH server passes it on.
func (m *machine) dial() (net.Conn, error) {
	last, _ := m.lastTold()
	m.mu.Lock()
	conn := m.conn
	m.mu.Unlock()
	channel, requests, err := conn.OpenChannel("forwarded-tcpip", ssh.Marshal(struct {
		Address    string
		Port       uint32
		Origin     string
		OriginPort uint32
	}{"127.0.0.1", last.Port, "127.0.0.1", 1}))
	if err != nil {
		return nil, err
	}
	go ssh.DiscardRequests(requests)
	return piped(channel, &incoming{unread: &unread{}}), nil
}

// A tunnelBench is a bench whose sandboxes are machines.
type tunnelBench struct {
	*bench
	t       *testing.T
	tunnels *tunnels
}

func newTunnelBench(t *testing.T, upstream http.Handler) *tunnelBench {
	b := &tunnelBench{bench: idleBench(t, upstream), t: t}
	b.tunnels = newTunnels(b.proxy, newKey(t), "certificate")
	b.proxy.start(b.real.pool())
	t.Cleanup(func() {
		b.tunnels.mu.Lock()
		defer b.tunnels.mu.Unlock()
		for _, one := range b.tunnels.all {
			one.end()
		}
	})
	return b
}

func (b *tunnelBench) ask(method, path string, request any) *httptest.ResponseRecorder {
	content, ok := request.(string)
	if !ok {
		text, err := json.Marshal(request)
		must(b.t, err)
		content = string(text)
	}
	w := httptest.NewRecorder()
	b.tunnels.routes.ServeHTTP(w, httptest.NewRequest(method, "/v1/sandboxes/"+path, strings.NewReader(content)))
	return w
}

func hostKeyOf(m *machine) string { return string(ssh.MarshalAuthorizedKey(m.hostKey.PublicKey())) }

func (b *tunnelBench) open(id string, m *machine, headers rules) *httptest.ResponseRecorder {
	return b.ask("PUT", id, object{"address": m.address, "hostKey": hostKeyOf(m), "headers": headers})
}

func (b *tunnelBench) mustOpen(id string, headers rules) *machine {
	b.t.Helper()
	m := newMachine(b.t)
	if w := b.open(id, m, headers); w.Code != http.StatusOK {
		b.t.Fatalf("open: %d %s", w.Code, w.Body)
	}
	return m
}

func (b *tunnelBench) from(m *machine, http2 bool) *http.Client {
	client := b.client(b.ours, http2)
	client.Transport.(*http.Transport).DialContext = func(context.Context, string, string) (net.Conn, error) { return m.dial() }
	return client
}

func eventually(t *testing.T, what string, done func() bool) {
	t.Helper()
	for late := time.Now().Add(10 * time.Second); !done(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(late) {
			t.Fatal("never: " + what)
		}
	}
}

func keyed(value string) rules { return rules{"api.test": {"Authorization": value}} }

func said(t *testing.T, client *http.Client, url string) string {
	t.Helper()
	response, err := client.Get(url)
	if err != nil {
		return "cut"
	}
	defer response.Body.Close()
	text, _ := io.ReadAll(response.Body)
	return string(text)
}

var repeatsKey = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, r.Header.Get("Authorization")) })

func TestTheTunnelSaysWhichSandboxItIs(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	one, two := b.mustOpen("one", keyed("first")), b.mustOpen("two", keyed("second"))
	bare := b.mustOpen("three", rules{})
	for _, http2 := range []bool{false, true} {
		if got := said(t, b.from(one, http2), "https://api.test/"); got != "first" {
			t.Errorf("the first sandbox gets %q", got)
		}
		if got := said(t, b.from(two, http2), "https://api.test/"); got != "second" {
			t.Errorf("the second sandbox gets %q", got)
		}
		if got := said(t, b.from(bare, http2), "https://api.test/"); got != "cut" {
			t.Errorf("a sandbox without rules gets %q", got)
		}
		// Not even without a header: a tunnel is no way out to other hosts.
		if got := said(t, b.from(one, http2), "https://plain.test/"); got != "cut" {
			t.Errorf("a host without a rule answers %q", got)
		}
	}
	if last, _ := one.lastTold(); last.Port < 61_000 || !slices.Equal(last.Hosts, []string{"api.test"}) {
		t.Errorf("the sandbox was told %+v", last)
	}
	if last, _ := bare.lastTold(); last.Hosts == nil {
		t.Error("no hosts must be an empty list")
	}
	if log := b.log.String(); strings.Contains(log, "first") || strings.Contains(log, "second") {
		t.Errorf("log: %s", log)
	}
}

func TestNothingHappensBeforeTheHostKeyIsRight(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	m, stranger := newMachine(t), newMachine(t)
	connected := func(m *machine) func() bool {
		return func() bool {
			m.mu.Lock()
			defer m.mu.Unlock()
			return m.conn != nil
		}
	}
	nothing := func(what string, m *machine) {
		t.Helper()
		m.mu.Lock()
		defer m.mu.Unlock()
		if len(m.asked) != 0 {
			t.Errorf("%s was asked for %v", what, m.asked)
		}
	}

	if w := b.ask("PUT", "one/early", object{"address": m.address}); w.Code != http.StatusOK {
		t.Fatalf("early: %d %s", w.Code, w.Body)
	}
	eventually(t, "the early connection", connected(m))
	time.Sleep(100 * time.Millisecond)
	nothing("a sandbox with an unknown key", m)
	soon, end := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer end()
	read := httptest.NewRecorder()
	b.tunnels.routes.ServeHTTP(read, httptest.NewRequestWithContext(soon, "GET", "/v1/sandboxes/one/file?path=/a", nil))
	if read.Code == http.StatusOK {
		t.Error("a file was read over it")
	}
	nothing("a sandbox with an unknown key", m)

	// Somebody else is at the address: both when that is known only later, and from the start.
	b.ask("PUT", "two/early", object{"address": stranger.address})
	eventually(t, "the early connection", connected(stranger))
	ctx, stop := context.WithTimeout(context.Background(), time.Second)
	defer stop()
	w := httptest.NewRecorder()
	text, _ := json.Marshal(object{"address": stranger.address, "hostKey": hostKeyOf(m), "headers": keyed("x")})
	b.tunnels.routes.ServeHTTP(w, httptest.NewRequestWithContext(ctx, "PUT", "/v1/sandboxes/two", strings.NewReader(string(text))))
	if w.Code == http.StatusOK {
		t.Error("a tunnel to somebody else")
	}
	nothing("somebody else", stranger)

	if w := b.open("one", m, keyed("first")); w.Code != http.StatusOK {
		t.Fatalf("open: %d %s", w.Code, w.Body)
	}
	if got := said(t, b.from(m, true), "https://api.test/"); got != "first" {
		t.Errorf("got %q", got)
	}
}

func TestASandboxCanOpenNothingElse(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	m := b.mustOpen("one", keyed("first"))
	m.mu.Lock()
	conn, asked := m.conn, slices.Clone(m.asked)
	m.mu.Unlock()
	slices.Sort(asked)
	if !slices.Equal(asked, []string{"session", "tcpip-forward"}) {
		t.Errorf("the sandbox was asked for %v", asked)
	}
	for _, kind := range []string{
		"session", "x11", "auth-agent@openssh.com", "direct-tcpip", "direct-streamlocal@openssh.com", "forwarded-streamlocal@openssh.com", "tun@openssh.com",
	} {
		if channel, _, err := conn.OpenChannel(kind, nil); err == nil {
			t.Errorf("%s was accepted", kind)
			channel.Close()
		}
	}
	for _, kind := range []string{"tcpip-forward", "streamlocal-forward@openssh.com"} {
		if ok, _, err := conn.SendRequest(kind, true, ssh.Marshal(struct {
			Address string
			Port    uint32
		}{"127.0.0.1", 0})); ok || err != nil {
			t.Errorf("%s: %v %v", kind, ok, err)
		}
	}
	if got := said(t, b.from(m, true), "https://api.test/"); got != "first" {
		t.Errorf("afterwards: %q", got)
	}
}

func TestWhatOneTunnelCanTake(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	m, other := b.mustOpen("one", keyed("first")), b.mustOpen("two", keyed("second"))
	m.mu.Lock()
	server := m.conn
	m.mu.Unlock()
	// Channels whose end the sandbox never confirms: it doesn't read what comes on them.
	var channels []ssh.Channel
	for range tunnelMost.conns {
		channel, _, err := server.OpenChannel("forwarded-tcpip", nil)
		must(t, err)
		channels = append(channels, channel)
	}
	if channel, _, err := server.OpenChannel("forwarded-tcpip", nil); err == nil {
		t.Error("one more was accepted")
		channel.Close()
	}
	if got := said(t, b.from(other, true), "https://api.test/"); got != "second" {
		t.Errorf("another sandbox: %q", got)
	}
	for _, channel := range channels {
		channel.Close()
	}
	eventually(t, "a new connection", func() bool { return said(t, b.from(m, false), "https://api.test/") == "first" })
}

func TestStuckUploadsHoldUpNoOtherTunnel(t *testing.T) {
	end := make(chan struct{})
	b := newTunnelBench(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/stuck" {
			<-end
			return
		}
		_, _ = io.Copy(w, r.Body)
	}))
	t.Cleanup(func() { close(end) })
	one, two := b.mustOpen("one", keyed("first")), b.mustOpen("two", keyed("second"))
	for _, http2 := range []bool{false, true} {
		var sent atomic.Int64
		client := b.from(one, http2)
		client.Timeout = 0
		for range 20 {
			go func() {
				response, err := client.Post("https://api.test/stuck", "", readerFunc(func(p []byte) (int, error) {
					sent.Add(int64(len(p)))
					return len(p), nil
				}))
				if err == nil {
					response.Body.Close()
				}
			}()
		}
		eventually(t, "the uploads get stuck", func() bool {
			before := sent.Load()
			time.Sleep(500 * time.Millisecond)
			return before > 0 && sent.Load() == before
		})
		for who, m := range map[string]*machine{"the same sandbox": one, "another one": two} {
			client := b.from(m, http2)
			client.Timeout = 5 * time.Second
			response, err := client.Post("https://api.test/", "", strings.NewReader("hello"))
			if err != nil {
				t.Errorf("%s, HTTP/2 %v: %v", who, http2, err)
				continue
			}
			if text, _ := io.ReadAll(response.Body); string(text) != "hello" {
				t.Errorf("%s, HTTP/2 %v: %q", who, http2, text)
			}
			response.Body.Close()
		}
	}
	// Those that are left are of HTTP/2 and before.
	_, times := one.lastTold()
	one.cut()
	eventually(t, "the tunnel comes back", func() bool { _, now := one.lastTold(); return now > times })
	eventually(t, "the uploads end with the tunnel", func() bool { return b.bench.open("one") == (load{}) })
}

func ends(t *testing.T) {
	t.Helper()
	eventually(t, "the connection ends", func() bool {
		stacks := make([]byte, 4<<20)
		return !strings.Contains(string(stacks[:runtime.Stack(stacks, true)]), "(*tunnels).connect(")
	})
}

func TestWhatASandboxAnswersWhenItIsTold(t *testing.T) {
	status := func(payload string) func(ssh.Channel) {
		return func(channel ssh.Channel) {
			_, _ = io.WriteString(channel, "ready\n")
			_, _ = channel.SendRequest("exit-status", false, []byte(payload))
		}
	}
	for what, odd := range map[string]func(ssh.Channel){
		"nothing": func(ssh.Channel) {},
		"not that it is ready": func(channel ssh.Channel) {
			if n, _ := channel.Read(make([]byte, 1)); n != 0 {
				t.Error("it was told before it was ready")
			}
		},
		"that it failed": status("\x00\x00\x00\x01"),
		"half a status":  status("\x00"),
		"a signal": func(channel ssh.Channel) {
			_, _ = io.WriteString(channel, "ready\n")
			_, _ = channel.SendRequest("exit-signal", false, nil)
		},
		"much, and stays": func(channel ssh.Channel) {
			status("")(channel)
			for range 100 {
				_, _ = channel.SendRequest("x", false, nil)
			}
			_ = channel.CloseWrite()
			<-t.Context().Done()
		},
	} {
		t.Run(what, func(t *testing.T) {
			b, m := newTunnelBench(t, repeatsKey), newMachine(t)
			m.odd = odd
			ctx, stop := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			defer stop()
			w := httptest.NewRecorder()
			text, _ := json.Marshal(object{"address": m.address, "hostKey": hostKeyOf(m), "headers": keyed("x")})
			b.tunnels.routes.ServeHTTP(w, httptest.NewRequestWithContext(ctx, "PUT", "/v1/sandboxes/one", strings.NewReader(string(text))))
			if w.Code != http.StatusBadGateway {
				t.Errorf("open: %d %s", w.Code, w.Body)
			}
			b.ask("DELETE", "one", "")
			ends(t)
		})
	}
}

func TestAnEarlyTunnelTakesNothingAndEnds(t *testing.T) {
	b, m := newTunnelBench(t, repeatsKey), newMachine(t)
	b.ask("PUT", "one/early", object{"address": m.address})
	eventually(t, "the early connection", func() bool { m.mu.Lock(); defer m.mu.Unlock(); return m.conn != nil })
	for range 40 {
		if channel, _, err := m.conn.OpenChannel("forwarded-tcpip", nil); err == nil {
			t.Error("a channel was accepted")
			channel.Close()
		}
	}
	b.ask("DELETE", "one", "")
	ends(t)
}

func TestAnEarlyTunnelThatNobodyOpensEnds(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	b.tunnels.patience = time.Second
	left, opened := newMachine(t), newMachine(t)
	b.ask("PUT", "one/early", object{"address": left.address})
	b.ask("PUT", "two/early", object{"address": opened.address})
	eventually(t, "the early connection", func() bool { left.mu.Lock(); defer left.mu.Unlock(); return left.conn != nil })
	if w := b.open("two", opened, keyed("second")); w.Code != http.StatusOK {
		t.Fatalf("open: %d %s", w.Code, w.Body)
	}
	_ = left.conn.Wait()
	if w := b.ask("GET", "one/file?path=/a", ""); w.Code != http.StatusConflict {
		t.Errorf("the tunnel is still there: %d %s", w.Code, w.Body)
	}
	time.Sleep(b.tunnels.patience / 2)
	if got := said(t, b.from(opened, true), "https://api.test/"); got != "second" {
		t.Errorf("the tunnel that was opened says %q", got)
	}
	// It can still be opened.
	if w := b.open("one", left, keyed("first")); w.Code != http.StatusOK {
		t.Errorf("open: %d %s", w.Code, w.Body)
	}
}

func TestWhatTunnelsLeaveUnread(t *testing.T) {
	b := newTunnelBench(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/refused" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
	}))
	b.tunnels.unread.most = 8 << 20
	one, two := b.mustOpen("one", keyed("first")), b.mustOpen("two", keyed("second"))
	count := func() int {
		b.tunnels.unread.mu.Lock()
		defer b.tunnels.unread.mu.Unlock()
		return int(b.tunnels.unread.all)
	}

	// What is read counts no more, however much it is.
	zeros := readerFunc(func(p []byte) (int, error) { return len(p), nil })
	client := b.from(two, true)
	response, err := client.Post("https://api.test/", "", io.LimitReader(zeros, 64<<20))
	must(t, err)
	response.Body.Close()
	if left := count(); left > 1<<20 {
		t.Errorf("%d bytes count after an upload", left)
	}

	// What the sandbox still sends when this side has closed first is read too.
	for range 5 {
		short := b.from(two, false)
		if response, err := short.Post("https://api.test/refused", "", io.LimitReader(zeros, 1<<20)); err == nil {
			response.Body.Close()
		}
		short.CloseIdleConnections()
	}
	eventually(t, "nothing counts after uploads that were refused", func() bool { return count() < 1<<20 })

	// What SSH adds stops counting when no channel is open.
	if count() == 0 {
		t.Error("nothing counts while a channel is open")
	}
	client.CloseIdleConnections()
	eventually(t, "nothing counts without a channel", func() bool { return count() == 0 })
	if w := b.ask("POST", "two/exec", object{"command": "x", "timeoutMs": 1000}); w.Code != http.StatusOK {
		t.Errorf("exec: %d %s", w.Code, w.Body)
	}
	eventually(t, "nothing counts after a call", func() bool { return count() == 0 })

	// The one that holds the most is cut, not the one that passes the limit.
	fill := func(m *machine, times, size int) {
		t.Helper()
		m.mu.Lock()
		server := m.conn
		m.mu.Unlock()
		channel, requests, err := server.OpenChannel("forwarded-tcpip", nil)
		must(t, err)
		go ssh.DiscardRequests(requests)
		for range times {
			if _, err := channel.Stderr().Write(make([]byte, size)); err != nil {
				return
			}
		}
	}
	told := func(m *machine) int { _, times := m.lastTold(); return times }
	for range 3 {
		fill(one, 16, 100<<10)
	}
	eventually(t, "one holds 5 MB", func() bool { return count() > 9<<19 })
	for range 3 {
		fill(two, 16, 100<<10)
	}
	eventually(t, "the first tunnel is cut and comes back", func() bool { return told(one) == 2 })
	if told(two) != 1 {
		t.Error("the other sandbox's tunnel was cut too")
	}
	if !strings.Contains(b.log.String(), errTooMuch.Error()) {
		t.Error("the log doesn't say why")
	}

	// Single bytes: half a megabyte of them takes 24 MB.
	fill(two, 1<<19, 1)
	eventually(t, "the second tunnel is cut and comes back", func() bool { return told(two) == 2 && count() < 1<<20 })
}

func TestAConnectionThatEndedTakesWrites(t *testing.T) {
	ours, theirs := net.Pipe()
	theirs.Close()
	in := (&unread{most: 1, by: map[*incoming]*held{}}).from(ours)
	if n, err := in.Write([]byte("four")); n != 4 || err != nil {
		t.Errorf("wrote %d, %v", n, err)
	}
	if _, err := in.Read(make([]byte, 1)); err == nil {
		t.Error("the connection goes on")
	}
}

func TestATunnelWithTooManyChannelsIsCut(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	b.tunnels.unread.uses = 3 * 20
	m := b.mustOpen("one", keyed("first"))
	m.mu.Lock()
	m.silent = true
	m.mu.Unlock()
	for range 25 {
		ctx, stop := context.WithTimeout(context.Background(), 20*time.Millisecond)
		b.tunnels.routes.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(ctx, "POST", "/v1/sandboxes/one/directory", strings.NewReader(`{"path":"/a"}`)))
		stop()
	}
	eventually(t, "the tunnel is cut and comes back", func() bool { _, times := m.lastTold(); return times == 2 })
}

func TestRulesChangeWhileATunnelIsUp(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	m := b.mustOpen("one", keyed("first"))
	client := b.from(m, true)
	set := func(headers rules) {
		t.Helper()
		if w := b.ask("PUT", "one/headers", object{"headers": headers}); w.Code != http.StatusOK {
			t.Fatalf("headers: %d %s", w.Code, w.Body)
		}
	}
	set(keyed("second"))
	if got := said(t, client, "https://api.test/"); got != "second" {
		t.Errorf("got %q", got)
	}
	if _, times := m.lastTold(); times != 1 {
		t.Errorf("a new value was told, %d times", times)
	}
	set(rules{"api.test": {"Authorization": "second"}, "old.test": {"Authorization": "old"}})
	if last, times := m.lastTold(); times != 2 || !slices.Equal(last.Hosts, []string{"api.test", "old.test"}) {
		t.Errorf("a new host: told %+v, %d times", last, times)
	}
	if got := said(t, client, "https://old.test/"); got != "old" {
		t.Errorf("got %q", got)
	}
	set(rules{})
	if got := said(t, client, "https://api.test/"); got != "cut" {
		t.Errorf("a removed key still works: %q", got)
	}
	if w := b.ask("PUT", "none/headers", object{"headers": rules{}}); w.Code != http.StatusConflict {
		t.Errorf("without a tunnel: %d", w.Code)
	}
	if w := b.ask("PUT", "one/headers", object{"headers": rules{"*": {"A": "x"}}}); w.Code != http.StatusBadRequest {
		t.Errorf("a bad rule: %d", w.Code)
	}
}

func TestATunnelComesBack(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	m := b.mustOpen("one", keyed("first"))
	before, _ := m.lastTold()
	m.cut()
	eventually(t, "the sandbox is told again", func() bool { _, times := m.lastTold(); return times == 2 })
	if after, _ := m.lastTold(); after.Port == before.Port || !slices.Equal(after.Hosts, before.Hosts) {
		t.Errorf("told %+v, after %+v", after, before)
	}
	eventually(t, "a request", func() bool { return said(t, b.from(m, true), "https://api.test/") == "first" })

	// A call that waits for a tunnel that is replaced has not been made, and says so.
	m.listener.Close()
	m.cut()
	eventually(t, "the tunnel is down", func() bool {
		t := b.tunnels.all["one"]
		t.mu.Lock()
		defer t.mu.Unlock()
		return t.client == nil
	})
	waiting := make(chan int, 1)
	go func() { waiting <- b.ask("GET", "one/file?path=/a", "").Code }()
	time.Sleep(100 * time.Millisecond)

	// The same sandbox on another machine.
	next := newMachine(t)
	if w := b.open("one", next, keyed("moved")); w.Code != http.StatusOK {
		t.Fatalf("open: %d %s", w.Code, w.Body)
	}
	if code := <-waiting; code != http.StatusConflict {
		t.Errorf("the call that waited: %d", code)
	}
	if got := said(t, b.from(next, true), "https://api.test/"); got != "moved" {
		t.Errorf("got %q", got)
	}
	if got := said(t, b.from(m, true), "https://api.test/"); got != "cut" {
		t.Errorf("the machine before it still gets %q", got)
	}
}

// between passes bytes to a machine until it is told to stop, without closing anything.
func between(t *testing.T, m *machine) (address string, silent *atomic.Bool) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	must(t, err)
	silent = &atomic.Bool{}
	ctx, end := context.WithCancel(context.Background())
	t.Cleanup(func() { end(); listener.Close() })
	pass := func(to, from net.Conn) {
		context.AfterFunc(ctx, func() { from.Close() })
		_, _ = io.Copy(to, readerFunc(func(p []byte) (int, error) {
			n, err := from.Read(p)
			if silent.Load() {
				<-ctx.Done()
			}
			return n, err
		}))
	}
	go func() {
		for {
			near, err := listener.Accept()
			if err != nil {
				return
			}
			silent.Store(false)
			far, err := net.Dial("tcp4", m.address)
			if err != nil {
				return
			}
			go pass(near, far)
			go pass(far, near)
		}
	}()
	return listener.Addr().String(), silent
}

func TestASilentTunnelIsMadeAgain(t *testing.T) {
	b, m := newTunnelBench(t, repeatsKey), newMachine(t)
	b.tunnels.asks, b.tunnels.silence = 50*time.Millisecond, 500*time.Millisecond
	address, silent := between(t, m)
	if w := b.ask("PUT", "one", object{"address": address, "hostKey": hostKeyOf(m), "headers": keyed("first")}); w.Code != http.StatusOK {
		t.Fatalf("open: %d %s", w.Code, w.Body)
	}
	time.Sleep(time.Second)
	if _, times := m.lastTold(); times != 1 {
		t.Fatalf("a tunnel that answers was made %d times", times)
	}
	silent.Store(true)
	eventually(t, "the tunnel is made again", func() bool { _, times := m.lastTold(); return times == 2 })
	eventually(t, "a request", func() bool { return said(t, b.from(m, true), "https://api.test/") == "first" })
}

func TestATunnelIsGivenUp(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	b.tunnels.patience = 300 * time.Millisecond
	m := b.mustOpen("one", keyed("first"))
	m.listener.Close()
	m.cut()
	ends(t)
	if w := b.ask("GET", "one/file?path=/a", ""); w.Code != http.StatusConflict {
		t.Errorf("a call afterwards: %d %s", w.Code, w.Body)
	}
	if hosts := b.proxy.book.hosts("one"); len(hosts) != 0 {
		t.Errorf("rules are left for %v", hosts)
	}
	if !strings.Contains(b.log.String(), "given up") {
		t.Error("the log doesn't say so")
	}
}

func TestCallsReachTheHelperThroughTheTunnel(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	m := b.mustOpen("one", rules{})
	for _, call := range []struct {
		method, path string
		request      any
		want         string
	}{
		{"PUT", "one/file?path=/a", "content", `{}`},
		{"GET", "one/file?path=/a", "", `hello`},
		{"POST", "one/exec", object{"command": "x", "timeoutMs": 1000}, `{"exitCode":3,"stdout":"out"}`},
		{"POST", "one/commands", object{"command": "x"}, `{"started":true}` + "\n" + `{"ended":true}`},
	} {
		if w := b.ask(call.method, call.path, call.request); w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != call.want {
			t.Errorf("%s %s: %d %s", call.method, call.path, w.Code, w.Body)
		}
	}

	// The answer comes although nobody reads the rest of the file.
	m.refuses = true
	if w := b.ask("PUT", "one/file?path=/a", strings.Repeat("x", 8<<20)); w.Code != http.StatusBadRequest {
		t.Errorf("a refused file: %d %s", w.Code, w.Body)
	}

	// The agent ended the helper. It is started again, and the call is made once.
	m.mu.Lock()
	m.helper, m.calls = false, nil
	m.mu.Unlock()
	if w := b.ask("POST", "one/exec", object{"command": "again", "timeoutMs": 1000}); w.Code != http.StatusOK {
		t.Errorf("without a helper: %d %s", w.Code, w.Body)
	}
	m.mu.Lock()
	if len(m.calls) != 1 {
		t.Errorf("%d calls arrived", len(m.calls))
	}
	m.mu.Unlock()

	// The most that a command may print, in characters.
	for size, want := range map[int]int{maxStdout: http.StatusOK, maxStdout + 1: http.StatusRequestEntityTooLarge} {
		m.prints = strings.Repeat("é", size)
		if w := b.ask("POST", "one/exec", object{"command": "x", "timeoutMs": 60_000}); w.Code != want {
			t.Errorf("%d characters: %d", size, w.Code)
		}
	}

	// A call ends with its caller, though the sandbox says nothing.
	ctx, stop := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer stop()
	began, w := time.Now(), httptest.NewRecorder()
	b.tunnels.routes.ServeHTTP(w, httptest.NewRequestWithContext(ctx, "POST", "/v1/sandboxes/one/directory", strings.NewReader(`{"path":"/a"}`)))
	if w.Code != http.StatusBadGateway || time.Since(began) > 5*time.Second {
		t.Errorf("a silent helper: %d after %s", w.Code, time.Since(began))
	}
	if w := b.ask("GET", "none/file?path=/a", ""); w.Code != http.StatusConflict {
		t.Errorf("without a tunnel: %d %s", w.Code, w.Body)
	}
	if strings.Contains(b.log.String(), planted) {
		t.Error("the log repeats what a sandbox said")
	}
}

// A door is a gateway: it lets in whoever knows the token, and connects them to one machine.
type door struct {
	gateway
	mu     sync.Mutex
	conns  []*ssh.ServerConn
	wanted []string
	token  string
}

func newDoor(t *testing.T, token string, behind *machine) *door {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	must(t, err)
	key := newKey(t)
	d := &door{token: token, gateway: gateway{Address: listener.Addr().String(), Token: token, Fingerprint: ssh.FingerprintSHA256(key.PublicKey())}}
	t.Cleanup(func() { listener.Close(); d.cut() })
	config := &ssh.ServerConfig{NoClientAuth: true, NoClientAuthCallback: func(who ssh.ConnMetadata) (*ssh.Permissions, error) {
		d.mu.Lock()
		defer d.mu.Unlock()
		if who.User() != d.token {
			return nil, errLogin
		}
		return nil, nil
	}}
	config.AddHostKey(key)
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				server, offered, requests, err := ssh.NewServerConn(conn, config)
				if err != nil {
					return
				}
				d.mu.Lock()
				d.conns = append(d.conns, server)
				d.mu.Unlock()
				go ssh.DiscardRequests(requests)
				for one := range offered {
					var to struct {
						Host       string
						Port       uint32
						Origin     string
						OriginPort uint32
					}
					_ = ssh.Unmarshal(one.ExtraData(), &to)
					d.mu.Lock()
					d.wanted = append(d.wanted, one.ChannelType()+" "+net.JoinHostPort(to.Host, strconv.Itoa(int(to.Port))))
					d.mu.Unlock()
					far, err := net.Dial("tcp4", behind.address)
					if err != nil {
						_ = one.Reject(ssh.ConnectionFailed, "")
						continue
					}
					channel, asked, err := one.Accept()
					if err != nil {
						return
					}
					go ssh.DiscardRequests(asked)
					go func() { _, _ = io.Copy(channel, far); channel.Close() }()
					go func() { _, _ = io.Copy(far, channel); far.Close() }()
				}
			}()
		}
	}()
	return d
}

func (d *door) cut() {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, conn := range d.conns {
		conn.Close()
	}
}

func (d *door) allow(token string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.token = token
}

func (b *tunnelBench) openBehind(id string, by gateway, headers rules) *httptest.ResponseRecorder {
	return b.ask("PUT", id, object{"address": "127.0.0.1:2222", "gateway": by, "headers": headers})
}

func TestATunnelGoesThroughAGateway(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	m := newMachine(t)
	d := newDoor(t, "made-up-token", m)
	if w := b.openBehind("one", d.gateway, keyed("first")); w.Code != http.StatusOK {
		t.Fatalf("open: %d %s", w.Code, w.Body)
	}
	if got := said(t, b.from(m, true), "https://api.test/"); got != "first" {
		t.Errorf("got %q", got)
	}
	if w := b.ask("GET", "one/file?path=/a", ""); w.Body.String() != "hello" {
		t.Errorf("a file: %d %s", w.Code, w.Body)
	}
	if want := []string{"direct-tcpip 127.0.0.1:2222"}; !slices.Equal(d.wanted, want) {
		t.Errorf("the gateway was asked for %v", d.wanted)
	}

	// It comes back by itself, with the token of the last open, which made no new connection.
	newer := d.gateway
	newer.Token = "a-newer-token"
	if w := b.openBehind("one", newer, keyed("second")); w.Code != http.StatusOK || len(d.wanted) != 1 {
		t.Errorf("open again: %d, %v", w.Code, d.wanted)
	}
	d.allow(newer.Token)
	d.cut()
	eventually(t, "the tunnel is back", func() bool { _, times := m.lastTold(); return times == 2 })
	eventually(t, "it has the last key", func() bool { return said(t, b.from(m, true), "https://api.test/") == "second" })

	// One whose token is over is given up at once, so that the next call gets another one.
	d.allow("yet another one")
	d.cut()
	eventually(t, "it is given up", func() bool { return b.ask("GET", "one/file?path=/a", "").Code == http.StatusConflict })
	if log := b.log.String(); strings.Contains(log, "token\"") || strings.Contains(log, d.Token) || strings.Contains(log, newer.Token) {
		t.Errorf("a token is in the log: %s", log)
	}
}

func TestAGatewayMustBeTheRightOne(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	b.tunnels.patience = 300 * time.Millisecond
	m := newMachine(t)
	d := newDoor(t, "made-up-token", m)
	other := d.gateway
	other.Fingerprint = ssh.FingerprintSHA256(newKey(t).PublicKey())
	if w := b.openBehind("one", other, keyed("first")); w.Code == http.StatusOK {
		t.Error("a tunnel through somebody else")
	}
	if len(d.conns) != 0 || m.conn != nil {
		t.Error("somebody else got the token")
	}
	for what, wrong := range map[string]object{
		"no token":       {"address": "127.0.0.1:2222", "gateway": gateway{Address: d.Address, Fingerprint: d.Fingerprint}, "headers": rules{}},
		"no fingerprint": {"address": "127.0.0.1:2222", "gateway": gateway{Address: d.Address, Token: d.Token}, "headers": rules{}},
		"a key as well":  {"address": "127.0.0.1:2222", "gateway": d.gateway, "hostKey": hostKeyOf(m), "headers": rules{}},
		"neither":        {"address": "127.0.0.1:2222", "headers": rules{}},
	} {
		if w := b.ask("PUT", "two", wrong); w.Code != http.StatusBadRequest {
			t.Errorf("%s: %d", what, w.Code)
		}
	}
}

func TestPinningAnEarlyTunnelWakesRetryAtOnce(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	// Reject auth once so keep() enters a retry pause, then allow auth right before open() pins the host key.
	var allow atomic.Bool
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	must(t, err)
	m := &machine{t: t, address: listener.Addr().String(), hostKey: newKey(t), listener: listener}
	t.Cleanup(func() {
		listener.Close()
		m.cut()
	})
	var tries atomic.Int32
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				tries.Add(1)
				if !allow.Load() {
					conn.Close()
					return
				}
				m.serve(conn)
			}()
		}
	}()
	b.ask("PUT", "one/early", object{"address": m.address})
	eventually(t, "early try", func() bool { return tries.Load() >= 1 })
	allow.Store(true)
	since := time.Now()
	if w := b.open("one", m, keyed("first")); w.Code != http.StatusOK {
		t.Fatalf("open: %d %s", w.Code, w.Body)
	}
	if took := time.Since(since); took > 500*time.Millisecond {
		t.Errorf("open took %v after pinning", took)
	}
	b.ask("DELETE", "one", "")
	ends(t)
}

func TestAGatewayRetriesQuicklyAtStart(t *testing.T) {
	b := newTunnelBench(t, repeatsKey)
	m := newMachine(t)
	// Reject the first dial from the gateway so keep() retries once with the initial 100ms pause.
	orig := m.address
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	must(t, err)
	t.Cleanup(func() { listener.Close() })
	var dials atomic.Int32
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				if dials.Add(1) == 1 {
					conn.Close()
					return
				}
				real, err := net.Dial("tcp4", orig)
				if err != nil {
					conn.Close()
					return
				}
				go func() { _, _ = io.Copy(real, conn); real.Close() }()
				_, _ = io.Copy(conn, real)
				conn.Close()
			}()
		}
	}()
	d := newDoor(t, "made-up-token", &machine{address: listener.Addr().String()})
	since := time.Now()
	if w := b.openBehind("one", d.gateway, keyed("first")); w.Code != http.StatusOK {
		t.Fatalf("open: %d %s", w.Code, w.Body)
	}
	if took := time.Since(since); took > 700*time.Millisecond {
		t.Errorf("gateway retry took %v", took)
	}
	b.ask("DELETE", "one", "")
	ends(t)
}
