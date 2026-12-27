package main

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const planted = "planted-secret"

func newAuthority(t *testing.T) *authority {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	must(t, err)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	must(t, err)
	certificate, err := x509.ParseCertificate(der)
	must(t, err)
	return &authority{certificate: certificate, key: key, leaves: map[string]*tls.Certificate{}}
}

func (a *authority) pool() *x509.CertPool {
	pool := x509.NewCertPool()
	pool.AddCert(a.certificate)
	return pool
}

// A bench is the proxy between a client that trusts only its authority, and an upstream with another one.
type bench struct {
	proxy      *proxy
	address    string
	ours, real *authority
	log        *logged
	// How many connections the upstream has.
	far atomic.Int64
}

func newBench(t *testing.T, upstream http.Handler) *bench {
	b := idleBench(t, upstream)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	must(t, err)
	t.Cleanup(func() { listener.Close() })
	b.address = listener.Addr().String()
	trusted := b.real.pool()
	go func() { _ = b.proxy.serve(listener, trusted) }()
	return b
}

// idleBench is one whose proxy takes nothing yet.
func idleBench(t *testing.T, upstream http.Handler) *bench {
	b := &bench{ours: newAuthority(t), real: newAuthority(t), log: logInto(t)}

	server := httptest.NewUnstartedServer(upstream)
	server.EnableHTTP2 = true
	server.Config.ErrorLog = slog.NewLogLogger(slog.DiscardHandler, 0)
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		switch state {
		case http.StateNew:
			b.far.Add(1)
		case http.StateClosed:
			b.far.Add(-1)
		}
	}
	stranger := newAuthority(t)
	server.TLS = &tls.Config{GetCertificate: func(h *tls.ClientHelloInfo) (*tls.Certificate, error) {
		if h.ServerName == "stranger.test" {
			return stranger.leaf(h.ServerName) // Nobody trusts it.
		}
		return b.real.leaf(h.ServerName)
	}}
	server.TLS.GetConfigForClient = func(h *tls.ClientHelloInfo) (*tls.Config, error) {
		if h.ServerName == "old.test" {
			return &tls.Config{GetCertificate: server.TLS.GetCertificate, NextProtos: []string{"http/1.1"}}, nil
		}
		return nil, nil
	}
	server.StartTLS()
	t.Cleanup(server.Close)
	far := server.Listener.Addr().String()

	b.proxy = &proxy{
		book: newRuleBook(map[string]rules{first: {
			"api.test":      {"Authorization": "Bearer " + planted},
			"stranger.test": {"Authorization": "Bearer " + planted},
			"inside.test":   {"Authorization": "Bearer " + planted},
			"old.test":      {"Authorization": "Bearer " + planted},
		}}),
		authority: b.ours,
		window:    256 << 10,
		sandbox: func(from netip.Addr) (string, error) {
			if from == netip.MustParseAddr("127.0.0.2") {
				return second, nil
			}
			return first, nil
		},
		target:  func(*net.TCPConn) (netip.AddrPort, error) { return netip.MustParseAddrPort(far), nil },
		allowed: func(to netip.Addr) bool { return to == netip.MustParseAddr("127.0.0.1") },
	}
	b.proxy.connect = func(ctx context.Context, network, address string) (net.Conn, error) {
		if address == "inside.test:443" {
			address = "127.0.0.2:443"
		} else if strings.HasSuffix(address, ".test:443") {
			address = far
		}
		return b.proxy.dial(ctx, network, address)
	}
	return b
}

// client is a program in the sandbox: every connection it makes ends up at the proxy.
func (b *bench) client(trusts *authority, http2 bool) *http.Client {
	transport := &http.Transport{
		TLSClientConfig:   &tls.Config{RootCAs: trusts.pool()},
		ForceAttemptHTTP2: http2,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return new(net.Dialer).DialContext(ctx, "tcp4", b.address)
		},
	}
	return &http.Client{Transport: transport, Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func TestRuledHostGetsItsHeaderAndNothingElseChanges(t *testing.T) {
	type seen struct {
		header      http.Header
		query, host string
		proto, path string
	}
	got := make(chan seen, 1)
	b := newBench(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got <- seen{r.Header, r.URL.RawQuery, r.Host, r.Proto, r.URL.EscapedPath()}
		http.Redirect(w, r, "https://elsewhere.test/", http.StatusFound)
	}))
	for _, http2 := range []bool{false, true} {
		request, _ := http.NewRequest("GET", "https://api.test/a%2Fb?x=1;y=%zz", nil)
		request.Header.Set("Authorization", "Bearer placeholder")
		request.Header.Set("X-Forwarded-For", "1.2.3.4")
		response, err := b.client(b.ours, http2).Do(request)
		must(t, err)
		response.Body.Close()
		s := <-got
		if s.header.Get("Authorization") != "Bearer "+planted || len(s.header["Authorization"]) != 1 {
			t.Errorf("header: %v", s.header["Authorization"])
		}
		if s.query != "x=1;y=%zz" || s.path != "/a%2Fb" || s.host != "api.test" || s.header.Get("X-Forwarded-For") != "1.2.3.4" {
			t.Errorf("changed on the way: %+v", s)
		}
		if response.StatusCode != http.StatusFound {
			t.Errorf("the redirect was followed: %d", response.StatusCode)
		}
		if (response.ProtoMajor == 2) != http2 || s.proto != "HTTP/2.0" {
			t.Errorf("protocols: %s to the proxy, %s from it", response.Proto, s.proto)
		}
	}
	if log := b.log.String(); strings.Contains(log, planted) || strings.Contains(log, "zz") || !strings.Contains(log, "api.test") {
		t.Errorf("log: %s", log)
	}
}

func TestHostWithoutARuleIsUntouched(t *testing.T) {
	b := newBench(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, r.Header.Get("Authorization")) }))
	request, _ := http.NewRequest("GET", "https://plain.test/", nil)
	request.Header.Set("Authorization", "own")
	// It trusts only the real server's authority, so this works only when nobody answers in between.
	response, err := b.client(b.real, true).Do(request)
	must(t, err)
	defer response.Body.Close()
	if body, _ := io.ReadAll(response.Body); string(body) != "own" {
		t.Errorf("got %q", body)
	}
}

func TestRefusedRequests(t *testing.T) {
	b := newBench(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("a refused request got through") }))
	// Something must listen there, or nobody would notice that the address wasn't refused.
	inside, err := net.Listen("tcp4", "127.0.0.2:443")
	must(t, err)
	defer inside.Close()
	go func() {
		if conn, err := inside.Accept(); err == nil {
			t.Error("an inside address was reached")
			conn.Close()
		}
	}()
	for _, test := range []struct {
		method, url, host string
		status            int
	}{
		{"GET", "https://api.test/", "other.test", http.StatusMisdirectedRequest},
		{"GET", "https://inside.test/", "", http.StatusBadGateway},
		{"GET", "https://stranger.test/", "", http.StatusBadGateway},
		{"TRACE", "https://api.test/", "", http.StatusMisdirectedRequest},
		{"TRACK", "https://api.test/", "", http.StatusMisdirectedRequest},
		{"trace", "https://api.test/", "", http.StatusMisdirectedRequest},
	} {
		request, _ := http.NewRequest(test.method, test.url, nil)
		request.Host = test.host
		response, err := b.client(b.ours, false).Do(request)
		must(t, err)
		response.Body.Close()
		if response.StatusCode != test.status {
			t.Errorf("%s %s: %d, not %d", test.method, test.url, response.StatusCode, test.status)
		}
	}
	// An untouched connection may not go inside either.
	b.proxy.target = func(*net.TCPConn) (netip.AddrPort, error) { return netip.MustParseAddrPort("127.0.0.2:443"), nil }
	if response, err := b.client(b.real, false).Get("https://plain.test/"); err == nil {
		t.Errorf("an inside address was reached: %d", response.StatusCode)
	}
}

// All sandboxes share the proxy, so none may take much of it.
func TestWhatOneSandboxCanTake(t *testing.T) {
	b := newBench(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	slow, err := tls.Dial("tcp", b.address, &tls.Config{ServerName: "api.test", RootCAs: b.ours.pool()})
	must(t, err)
	defer slow.Close()
	began := time.Now()
	_, err = io.WriteString(slow, "GET / HTTP/1.1\r\nHost: api.test\r\n")
	must(t, err)

	request, _ := http.NewRequest("GET", "https://api.test/", nil)
	request.Header.Set("X-Large", strings.Repeat("a", 100<<10))
	response, err := b.client(b.ours, false).Do(request)
	must(t, err)
	response.Body.Close()
	if response.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
		t.Errorf("headers of 100 KB: %d", response.StatusCode)
	}

	client := b.client(b.ours, false)
	for range 300 {
		response, err := client.Get("https://api.test/")
		must(t, err)
		response.Body.Close()
	}
	if lines := strings.Count(b.log.String(), "\n"); lines < 50 || lines > 150 {
		t.Errorf("300 requests left %d lines in the log", lines)
	}

	var conns []net.Conn
	defer func() {
		for _, conn := range conns {
			conn.Close()
		}
	}()
	for range most.conns + 1 {
		conn, err := net.Dial("tcp4", b.address)
		must(t, err)
		conns = append(conns, conn)
	}
	// One that is let in stays open for some seconds, as nothing is sent on it.
	var refused atomic.Int64
	var all sync.WaitGroup
	for _, conn := range conns {
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
		all.Go(func() {
			if _, err := conn.Read(make([]byte, 1)); !errors.Is(err, os.ErrDeadlineExceeded) {
				refused.Add(1)
			}
		})
	}
	all.Wait()
	if n := refused.Load(); n == 0 || n > 10 {
		t.Errorf("%d of %d connections at once were refused", n, len(conns))
	}
	for _, conn := range conns {
		conn.Close()
	}
	for {
		if response, err := b.client(b.ours, false).Get("https://api.test/"); err == nil {
			response.Body.Close()
			break
		}
		if time.Since(began) > 9*time.Second {
			t.Fatal("closed connections still count")
		}
		time.Sleep(50 * time.Millisecond)
	}

	_ = slow.SetReadDeadline(began.Add(15 * time.Second))
	if _, err := io.Copy(io.Discard, slow); errors.Is(err, os.ErrDeadlineExceeded) {
		t.Error("a request may take for ever to begin")
	}
}

// One connection carries many requests, so these are counted too.
func TestOpenRequestsHaveAnEnd(t *testing.T) {
	arrived, end := make(chan struct{}, most.requests), make(chan struct{})
	b := newBench(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/held" {
			arrived <- struct{}{}
			<-end
		}
	}))
	release := sync.OnceFunc(func() { close(end) })
	t.Cleanup(release)
	// 0 is a request that was cut off.
	get := func(client *http.Client, path string) int {
		response, err := client.Get("https://api.test" + path)
		if err != nil {
			return 0
		}
		response.Body.Close()
		return response.StatusCode
	}
	var clients []*http.Client
	for range 5 {
		client := b.client(b.ours, true)
		client.Timeout = time.Minute
		// It has a connection now. Without one, each of many requests at once would open its own.
		if code := get(client, "/"); code != http.StatusOK {
			t.Fatalf("the first request: %d", code)
		}
		clients = append(clients, client)
	}
	var open sync.WaitGroup
	for n := range most.requests {
		open.Go(func() {
			if code := get(clients[n%len(clients)], "/held"); code != http.StatusOK {
				t.Errorf("one of the first %d requests: %d", most.requests, code)
			}
		})
	}
	late := time.After(time.Minute)
	for n := range most.requests {
		select {
		case <-arrived:
		case <-late:
			t.Fatalf("%d of %d requests arrived", n, most.requests)
		}
	}
	if code := get(clients[0], "/"); code != 0 {
		t.Errorf("one more request: %d", code)
	}
	release()
	open.Wait()
	if code := get(clients[0], "/"); code != http.StatusOK {
		t.Errorf("a request after the others ended: %d", code)
	}
}

// What a sandbox doesn't read is held here, and all of them share this memory.
func TestUnreadAnswersTakeLittleMemory(t *testing.T) {
	b := newBench(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.CopyN(w, zeros{}, 8<<20)
	}))
	inUse := func() int64 {
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	before := inUse()
	client := b.client(b.ours, true)
	// As little as HTTP/2 lets it take.
	client.Transport.(*http.Transport).HTTP2 = &http.HTTP2Config{MaxReceiveBufferPerStream: 64 << 10}
	for range 100 {
		response, err := client.Get("https://api.test/")
		must(t, err)
		defer response.Body.Close()
	}
	// The answers go on arriving for a moment. The client and the far server are in this process too.
	most := int64(0)
	for range 20 {
		time.Sleep(100 * time.Millisecond)
		most = max(most, inUse()-before)
	}
	if most > 200<<20 {
		t.Errorf("100 unread answers take %d MB", most>>20)
	}
}

func TestAllSandboxesShareTheProxy(t *testing.T) {
	book := newRuleBook(nil)
	asked := map[string][]load{}
	for n := range 20 {
		id := fmt.Sprint(n)
		for range most.requests + 1 {
			if given, ok := book.ask(id); ok {
				asked[id] = append(asked[id], given)
			}
		}
		if n == 0 && (len(asked[id]) != most.requests || book.all.large != most.large) {
			t.Errorf("one sandbox has %d requests open, %d of them large", len(asked[id]), book.all.large)
		}
	}
	if book.all != (load{requests: mostAll.requests, large: mostAll.large}) {
		t.Errorf("all of them have %+v open", book.all)
	}
	for id, given := range asked {
		for _, one := range given {
			book.answered(id, one)
		}
	}
	if book.all != (load{}) || len(book.loads) != 0 {
		t.Errorf("%+v is left, of %d sandboxes", book.all, len(book.loads))
	}
}

func TestBodiesFlowBothWays(t *testing.T) {
	size, next := int64(80<<20), make(chan struct{})
	b := newBench(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/upload" {
			sum := sha256.New()
			n, _ := io.Copy(sum, r.Body)
			fmt.Fprintf(w, "%d %x", n, sum.Sum(nil))
			return
		}
		_, _ = io.WriteString(w, "one\n")
		_ = http.NewResponseController(w).Flush()
		<-next
		_, _ = io.WriteString(w, "two\n")
	}))
	for _, http2 := range []bool{false, true} {
		sum := sha256.New()
		body := io.TeeReader(io.LimitReader(rand.Reader, size), sum)
		response, err := b.client(b.ours, http2).Post("https://api.test/upload", "", body)
		must(t, err)
		got, _ := io.ReadAll(response.Body)
		if want := fmt.Sprintf("%d %x", size, sum.Sum(nil)); string(got) != want {
			t.Errorf("upload: %s, not %s", got, want)
		}

		response, err = b.client(b.ours, http2).Get("https://api.test/stream")
		must(t, err)
		lines := bufio.NewReader(response.Body)
		if line, _ := lines.ReadString('\n'); line != "one\n" {
			t.Errorf("stream: %q", line)
		}
		next <- struct{}{}
		if line, _ := lines.ReadString('\n'); line != "two\n" {
			t.Errorf("stream: %q", line)
		}
	}
}

func TestWebSocket(t *testing.T) {
	b := newBench(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+planted || r.Header.Get("Upgrade") != "websocket" {
			t.Errorf("upgrade: %v", r.Header)
		}
		conn, buffer, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		_, _ = io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		_, _ = io.Copy(conn, buffer)
	}))
	conn, err := tls.Dial("tcp4", b.address, &tls.Config{RootCAs: b.ours.pool(), ServerName: "api.test"})
	must(t, err)
	defer conn.Close()
	_, err = io.WriteString(conn, "GET / HTTP/1.1\r\nHost: api.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	must(t, err)
	reader := bufio.NewReader(conn)
	response, err := http.ReadResponse(reader, nil)
	must(t, err)
	if response.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("status %d", response.StatusCode)
	}
	_, _ = io.WriteString(conn, "ping\n")
	if line, _ := reader.ReadString('\n'); line != "ping\n" {
		t.Errorf("echo: %q", line)
	}

	b.proxy.book.replace(first, rules{})
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := reader.ReadByte(); err == nil || strings.Contains(err.Error(), "timeout") {
		t.Errorf("a socket opened with a key outlived it: %v", err)
	}
}

func TestRuleChangesReachOpenConnections(t *testing.T) {
	began, next := make(chan string), make(chan struct{})
	b := newBench(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = http.NewResponseController(w).Flush()
		began <- r.Header.Get("Authorization")
		<-next
		_, _ = io.WriteString(w, "end")
	}))
	// begin starts a request and returns what its answer ends with, once the upstream goes on.
	begin := func(client *http.Client, host string) (key string, end chan string) {
		end = make(chan string, 1)
		go func() {
			response, err := client.Get((&url.URL{Scheme: "https", Host: host}).String())
			if err != nil {
				end <- "cut"
				return
			}
			body, err := io.ReadAll(response.Body)
			if err != nil {
				end <- "cut"
				return
			}
			end <- string(body)
		}()
		return <-began, end
	}
	expect := func(what string, end chan string, want string) {
		t.Helper()
		select {
		case got := <-end:
			if got != want {
				t.Errorf("%s: %q, not %q", what, got, want)
			}
		case <-time.After(5 * time.Second):
			t.Errorf("%s: nothing happened", what)
		}
	}

	client := b.client(b.ours, true)
	key, end := begin(client, "api.test")
	b.proxy.book.replace(first, rules{"api.test": {"authorization": "second"}})
	next <- struct{}{}
	expect("a new value", end, "end")
	if key != "Bearer "+planted {
		t.Errorf("first key: %q", key)
	}

	// The same connection, so the value is read for every request.
	if key, end = begin(client, "api.test"); key != "second" {
		t.Errorf("second key: %q", key)
	}
	_, untouched := begin(b.client(b.real, true), "plain.test")
	b.proxy.book.replace(first, rules{"plain.test": {"X-Key": "third"}})
	expect("a removed rule", end, "cut")
	expect("a first rule", untouched, "cut")
	close(next)
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

// stuckBench has an upstream that doesn't read what is sent to /stuck, and many such uploads from the first sandbox. The
// second one is ruled as well.
func stuckBench(t *testing.T) *bench {
	const uploads = 20 // More than may have a large answer.
	end := make(chan struct{})
	b := newBench(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/stuck" {
			<-end
			return
		}
		_, _ = io.Copy(w, r.Body)
	}))
	t.Cleanup(func() { close(end) })
	b.proxy.book.replace(second, rules{"api.test": {"Authorization": "Bearer " + planted}})

	var sent atomic.Int64
	client := b.client(b.ours, false)
	client.Timeout = 0
	for range uploads {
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
	late := time.Now().Add(20 * time.Second)
	for before, still := int64(0), 0; still < 5; {
		if time.Now().After(late) {
			t.Fatal("the uploads go on")
		}
		time.Sleep(100 * time.Millisecond)
		if now := sent.Load(); now != before || b.open(first).requests < uploads {
			before, still = now, 0
		} else {
			still++
		}
	}
	return b
}

func (b *bench) open(sandbox string) load {
	b.proxy.book.mu.Lock()
	defer b.proxy.book.mu.Unlock()
	return b.proxy.book.has(sandbox)
}

func TestStuckUploadsHoldUpNoOtherConnection(t *testing.T) {
	b := stuckBench(t)
	for _, from := range []string{"127.0.0.1", "127.0.0.2"} {
		for _, http2 := range []bool{false, true} {
			client := b.client(b.ours, http2)
			client.Timeout = 5 * time.Second
			client.Transport.(*http.Transport).DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
				dialer := net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(from)}}
				return dialer.DialContext(ctx, "tcp4", b.address)
			}
			response, err := client.Post("https://api.test/", "", strings.NewReader("hello"))
			if err != nil {
				t.Errorf("from %s, HTTP/2 %v: %v", from, http2, err)
				continue
			}
			if body, _ := io.ReadAll(response.Body); string(body) != "hello" {
				t.Errorf("from %s, HTTP/2 %v: %d %q", from, http2, response.StatusCode, body)
			}
			response.Body.Close()
		}
	}
}

func TestStuckUploadsEndWithTheirConnection(t *testing.T) {
	for what, end := range map[string]func(*ruleBook){
		"a sandbox that sleeps": func(book *ruleBook) { book.drop(first, false) },
		"a removed key":         func(book *ruleBook) { book.replace(first, rules{}) },
	} {
		t.Run(what, func(t *testing.T) {
			b := stuckBench(t)
			end(b.proxy.book)
			for late := time.Now().Add(5 * time.Second); b.open(first) != (load{}) || b.far.Load() != 0; {
				if time.Now().After(late) {
					t.Fatalf("%+v is left, and %d connections to the host", b.open(first), b.far.Load())
				}
				time.Sleep(10 * time.Millisecond)
			}
		})
	}
}

// A host without HTTP/2 needs a connection for each request at once. Few may stay, because nothing counts them.
func TestFewUnusedConnectionsStay(t *testing.T) {
	const requests = 40
	var here sync.WaitGroup
	here.Add(requests)
	b := newBench(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		if r.ProtoMajor != 1 {
			t.Errorf("the upstream speaks %s", r.Proto)
		}
		if r.URL.Path == "/together" {
			here.Done()
			here.Wait()
		}
	}))
	client := b.client(b.ours, true)
	get := func(path string) {
		response, err := client.Get("https://old.test" + path)
		if err != nil {
			t.Error(err)
			return
		}
		response.Body.Close()
	}
	get("/") // So that all others take the same connection.
	var all sync.WaitGroup
	for range requests {
		all.Go(func() { get("/together") })
	}
	all.Wait()
	// One for small answers and one for large ones.
	for late := time.Now().Add(5 * time.Second); b.far.Load() > 2; {
		if time.Now().After(late) {
			t.Fatalf("%d connections to the host stay", b.far.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
	if conns := b.open(first).conns; conns != 1 {
		t.Errorf("the sandbox has %d connections", conns)
	}
}

func TestRefusesBadRules(t *testing.T) {
	for _, bad := range []rules{
		{"api.test": {"A": "x\r\nB: y"}}, {"api.test": {"a b": "x"}}, {"api.test": {"host": "x"}}, {"api.test:443": {"A": "x"}},
		{"*": {"A": "x"}}, {"*.api.test": {"A": "x"}}, {"API.test": {"A": "x"}}, {"api.test": {}},
	} {
		if bad.valid() {
			t.Errorf("accepted: %v", bad)
		}
	}
}

func TestOnlyPublicAddresses(t *testing.T) {
	for address, want := range map[string]bool{
		"1.1.1.1": true, "10.200.0.2": false, "100.100.100.100": false, "169.254.169.254": false, "127.0.0.1": false, "255.255.255.255": false,
		"0.0.0.0": false, "192.168.1.1": false, "172.31.0.1": false, "239.1.1.1": false, "::1": false, "2606:4700::1111": false,
	} {
		if public(netip.MustParseAddr(address)) != want {
			t.Errorf("%s: public is %v", address, !want)
		}
	}
}

func TestCertificatesHaveAnEnd(t *testing.T) {
	a := newAuthority(t)
	for n := range maxLeaves + 10 {
		_, err := a.leaf(fmt.Sprintf("%d.api.test", n))
		must(t, err)
	}
	if len(a.leaves) > maxLeaves {
		t.Errorf("%d are kept", len(a.leaves))
	}
	if _, err := a.leaf(strings.Repeat("a", maxHost+1)); err == nil {
		t.Error("an endless name got one")
	}
}
