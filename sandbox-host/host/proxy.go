package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"errors"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// The firewall sends every connection a sandbox makes to port 443 here.
const proxyPort = 8443

// Of a request, and of an answer.
const maxHeaders = 64 << 10

// A proxy joins a sandbox's HTTPS connections to where they were going, unread. Only for a host that has a rule does it
// answer itself, set the rule's headers and send the request on. Those of a VM come from the firewall (serve), those of
// a sandbox elsewhere through its tunnel (tunnel.go).
type proxy struct {
	book      *ruleBook
	authority *authority
	// How much of a request's body it holds, for each connection. Go's own limit is 1 MB.
	window int
	// The sandbox that has an address, or an error for an address that nobody has.
	sandbox func(netip.Addr) (string, error)
	// Where a connection was going before the firewall turned it here.
	target func(*net.TCPConn) (netip.AddrPort, error)
	// Whether the proxy may connect to an address.
	allowed func(netip.Addr) bool
	// How it connects: dial, except that tests lead their made-up hosts elsewhere.
	connect func(ctx context.Context, network, address string) (net.Conn, error)

	ruled chan net.Conn
}

var errRefused = errors.New("the address isn't on the public internet")

// start makes the proxy ready for take.
func (x *proxy) start(roots *x509.CertPool) *http.Server {
	x.ruled = make(chan net.Conn)
	web := x.server(roots)
	go func() { _ = web.ServeTLS(queue(x.ruled), "", "") }()
	return web
}

// serve handles the connections of VMs until the listener closes.
func (x *proxy) serve(listener net.Listener, roots *x509.CertPool) error {
	web := x.start(roots)
	for {
		conn, err := listener.Accept()
		if errors.Is(err, net.ErrClosed) {
			return web.Close()
		}
		if err != nil {
			slog.Error("proxy: accept failed", "error", err)
			time.Sleep(50 * time.Millisecond)
			continue
		}
		go x.route(conn.(*net.TCPConn))
	}
}

// A queue hands connections that came some other way to a server.
type queue chan net.Conn

func (q queue) Accept() (net.Conn, error) { return <-q, nil }
func (queue) Close() error                { return nil }
func (queue) Addr() net.Addr              { return &net.TCPAddr{} }

// take handles a connection of this sandbox when its host has a rule. Otherwise it gives the connection back, as if
// nothing was read. It returns nil when there is nothing left to do. What it does for the connection ends with ctx.
func (x *proxy) take(ctx context.Context, id string, conn net.Conn) *sandboxConn {
	if !x.book.arrive(id) {
		conn.Close()
		return nil
	}
	host, whole := peek(conn)
	open, end := context.WithCancel(ctx)
	s := &sandboxConn{Conn: whole, book: x.book, id: id, host: host, open: open, end: end}
	if x.book.open(id, host, s) {
		x.ruled <- s
		return nil
	}
	return s
}

func (x *proxy) route(conn *net.TCPConn) {
	from := conn.RemoteAddr().(*net.TCPAddr).AddrPort().Addr().Unmap()
	id, err := x.sandbox(from)
	if err != nil {
		conn.Close()
		return
	}
	s := x.take(context.Background(), id, conn)
	if s == nil {
		return
	}
	defer s.Close()

	target, err := x.target(conn)
	if err != nil {
		return
	}
	far, err := x.connect(context.Background(), "tcp4", target.String())
	if err != nil {
		return
	}
	defer far.Close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		if _, err := io.Copy(far, s); err != nil {
			// The sandbox's end broke off, or was closed because its rules changed.
			far.Close()
			return
		}
		_ = far.(*net.TCPConn).CloseWrite()
	}()
	if _, err := io.Copy(conn, far); err != nil {
		return
	}
	_ = conn.CloseWrite()
	<-done
}

// A sandboxConn is a connection from a sandbox, known to the rule book until it closes.
type sandboxConn struct {
	net.Conn
	book     *ruleBook
	id, host string
	// Done when it closes. Its connections to the host end with it, and so do its requests: one that waits until the host
	// reads more notices nothing else.
	open context.Context
	end  context.CancelFunc
	// How its requests reach the host. No other connection's are on these: requests of one HTTP/2 connection share how much
	// may be under way, so uploads that the host doesn't read hold up all of them.
	small, large *http.Transport
}

func (s *sandboxConn) Close() error {
	s.end()
	// Not under the book's lock, which the book holds when it closes one itself.
	go s.book.closed(s.id, s)
	return s.Conn.Close()
}

// dial connects to an address only if it is allowed. The check is made on the address in use, after any look-up, so a
// name can't change its meaning in between.
func (x *proxy) dial(ctx context.Context, _, address string) (net.Conn, error) {
	dialer := net.Dialer{
		Timeout: 10 * time.Second,
		Control: func(_, address string, _ syscall.RawConn) error {
			to, err := netip.ParseAddrPort(address)
			if err != nil {
				return err
			}
			if !x.allowed(to.Addr().Unmap()) {
				return errRefused
			}
			return nil
		},
	}
	// Only IPv4, as sandboxes have, so there is one set of addresses to refuse.
	return dialer.DialContext(ctx, "tcp4", address)
}

// A farConn is a connection to a host that has a rule.
type farConn struct {
	net.Conn
	forget func() bool
}

func (f farConn) Close() error {
	f.forget()
	return f.Conn.Close()
}

// transport makes a connection's requests to a host that has a rule. Of an answer over HTTP/2 that the sandbox doesn't
// read, it holds as much as window says: by default 4 MB, which a fast download over a long distance needs.
func (x *proxy) transport(s *sandboxConn, roots *x509.CertPool, window int) *http.Transport {
	return &http.Transport{
		DialContext: func(_ context.Context, network, address string) (net.Conn, error) {
			far, err := x.connect(s.open, network, address)
			if err != nil {
				return nil, err
			}
			return farConn{far, context.AfterFunc(s.open, func() { far.Close() })}, nil
		},
		TLSClientConfig:     &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
		TLSHandshakeTimeout: 10 * time.Second,
		ForceAttemptHTTP2:   true,
		HTTP2:               &http.HTTP2Config{MaxReceiveBufferPerStream: window, MaxReadFrameSize: 16 << 10},
		// Go's own limit is 10 MB.
		MaxResponseHeaderBytes: maxHeaders,
		// The answer goes on as it came.
		DisableCompression: true,
		// Nothing counts these. To a host without HTTP/2, every request at once has a connection of its own.
		MaxIdleConnsPerHost: 1,
		IdleConnTimeout:     90 * time.Second,
	}
}

// bySize sends a request with the transport it was counted for (ruleBook.ask).
type bySize struct{}

func (bySize) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Context().Value(grantKey{}).(grant).large {
		return connOf(r).large.RoundTrip(r)
	}
	return connOf(r).small.RoundTrip(r)
}

// silent is for Go's HTTP code. Its lines hold what somebody else sent, and name no sandbox.
var silent = log.New(io.Discard, "", 0)

// server answers for hosts that have a rule.
func (x *proxy) server(roots *x509.CertPool) *http.Server {
	forward := &httputil.ReverseProxy{
		ErrorLog:      silent,
		FlushInterval: -1,
		Transport:     bySize{},
		Rewrite: func(p *httputil.ProxyRequest) {
			conn := connOf(p.In)
			p.Out.URL = &url.URL{Scheme: "https", Host: conn.host, Path: p.In.URL.Path, RawPath: p.In.URL.RawPath, RawQuery: p.In.URL.RawQuery}
			p.Out.Host = conn.host
			// ReverseProxy takes these out, for proxies that would add their own.
			for _, name := range []string{"Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"} {
				if values := p.In.Header[name]; values != nil {
					p.Out.Header[name] = slices.Clone(values)
				}
			}
			for name, value := range p.In.Context().Value(grantKey{}).(grant).headers {
				p.Out.Header.Set(name, value)
			}
		},
		ModifyResponse: func(r *http.Response) error {
			conn := connOf(r.Request)
			slog.Info("proxy", "sandbox", conn.id, "host", conn.host, "status", r.StatusCode)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			reason := "unreachable"
			var certificate *tls.CertificateVerificationError
			switch {
			case errors.Is(err, errRefused):
				reason = "address refused"
			case errors.As(err, &certificate):
				reason = "certificate refused"
			case r.Context().Err() != nil:
				reason = "cut off"
			}
			conn := connOf(r)
			slog.Warn("proxy", "sandbox", conn.id, "host", conn.host, "reason", reason)
			http.Error(w, "The sandbox's proxy couldn't reach this host: "+reason+".", http.StatusBadGateway)
		},
	}
	return &http.Server{
		ErrorLog:    silent,
		IdleTimeout: 5 * time.Minute,
		// Also for the TLS handshake.
		ReadHeaderTimeout: 10 * time.Second,
		MaxHeaderBytes:    maxHeaders,
		HTTP2: &http.HTTP2Config{
			MaxConcurrentStreams: 100, MaxReadFrameSize: 16 << 10,
			MaxReceiveBufferPerConnection: x.window, MaxReceiveBufferPerStream: x.window,
		},
		TLSConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
				return x.authority.leaf(hostName(hello.ServerName))
			},
		},
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			s := conn.(*tls.Conn).NetConn().(*sandboxConn)
			s.small, s.large = x.transport(s, roots, 256<<10), x.transport(s, roots, 0)
			return context.WithValue(ctx, connKey{}, s)
		},
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn := connOf(r)
			given, ok := x.book.ask(conn.id)
			if !ok {
				// Not an answer, which would be held until the sandbox reads it.
				panic(http.ErrAbortHandler)
			}
			defer x.book.answered(conn.id, given)
			// Read for every request. A host that has lost its rule meanwhile isn't ours to answer for.
			headers := x.book.find(conn.id, conn.host)
			if headers == nil || unanswered[strings.ToUpper(r.Method)] || hostName(strings.TrimSuffix(r.Host, ":443")) != conn.host {
				http.Error(w, "misdirected request", http.StatusMisdirectedRequest)
				return
			}
			// An answer may begin while the request is still being sent. HTTP/2 always allows that.
			_ = http.NewResponseController(w).EnableFullDuplex()
			forward.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), grantKey{}, grant{headers, given.large == 1})))
		}),
	}
}

// Methods for tunnels and for tests of the way there, which no program in a sandbox needs. A server may take them in small
// letters too.
var unanswered = map[string]bool{http.MethodConnect: true, http.MethodTrace: true, "TRACK": true}

type (
	connKey  struct{}
	grantKey struct{}
)

// A grant is what a request gets from the rule book.
type grant struct {
	headers map[string]string
	large   bool
}

func connOf(r *http.Request) *sandboxConn { return r.Context().Value(connKey{}).(*sandboxConn) }

// hostName is a host as rules have it.
func hostName(name string) string { return strings.ToLower(strings.TrimSuffix(name, ".")) }

type readOnly struct {
	net.Conn
	reader io.Reader
}

func (r readOnly) Read(p []byte) (int, error) { return r.reader.Read(p) }
func (readOnly) Write([]byte) (int, error)    { return 0, io.ErrClosedPipe }

type replayed struct {
	net.Conn
	reader io.Reader
}

func (r replayed) Read(p []byte) (int, error) { return r.reader.Read(p) }

var errSeen = errors.New("seen")

// peek reads the host name from the start of a TLS connection, and returns the connection as if nothing was read. What
// isn't TLS, or stays quiet because its server speaks first, has no name.
func peek(conn net.Conn) (string, net.Conn) {
	var seen bytes.Buffer
	var name string
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_ = tls.Server(readOnly{conn, io.TeeReader(conn, &seen)}, &tls.Config{
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			name = hostName(hello.ServerName)
			return nil, errSeen
		},
	}).Handshake()
	_ = conn.SetReadDeadline(time.Time{})
	return name, replayed{conn, io.MultiReader(&seen, conn)}
}

// originalTarget asks the kernel where a redirected connection was going.
func originalTarget(conn *net.TCPConn) (netip.AddrPort, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return netip.AddrPort{}, err
	}
	var target netip.AddrPort
	var failure error
	err = raw.Control(func(fd uintptr) {
		// The answer to SO_ORIGINAL_DST is a sockaddr_in, which fits in this struct.
		address, err := unix.GetsockoptIPv6Mreq(int(fd), unix.IPPROTO_IP, unix.SO_ORIGINAL_DST)
		if err != nil {
			failure = err
			return
		}
		b := address.Multiaddr
		target = netip.AddrPortFrom(netip.AddrFrom4([4]byte(b[4:8])), binary.BigEndian.Uint16(b[2:4]))
	})
	return target, errors.Join(err, failure)
}

// The ranges of the firewall's `private` set (../deploy/firewall.nft), which the proxy's own connections don't pass.
var private = func() (ranges []netip.Prefix) {
	for _, text := range []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24",
		"192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
		"224.0.0.0/3",
	} {
		ranges = append(ranges, netip.MustParsePrefix(text))
	}
	return ranges
}()

// public is whether an address is on the public internet, and not this server's own.
func public(to netip.Addr) bool {
	if !to.Is4() || slices.ContainsFunc(private, func(p netip.Prefix) bool { return p.Contains(to) }) {
		return false
	}
	own, err := net.InterfaceAddrs()
	if err != nil {
		return false
	}
	return !slices.ContainsFunc(own, func(a net.Addr) bool {
		prefix, err := netip.ParsePrefix(a.String())
		return err == nil && prefix.Addr().Unmap() == to
	})
}
