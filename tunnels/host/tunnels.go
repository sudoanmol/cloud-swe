package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/crypto/ssh"
)

// What one sandbox may have open through its tunnel, and all of them together. An open request takes what it takes for a VM
// (rules.go), with 1 MB of its body, which makes 1 GB in all. What waits in the SSH library (unread.go) takes 0.7 GB.
var (
	tunnelMost    = load{conns: 300, requests: 100, large: 8}
	tunnelMostAll = load{conns: 1200, requests: 400, large: 32}
)

const mostUnread = 512 << 20

// How many channels of one tunnel may be in use, those to its helper included. One that this side has closed counts until
// the sandbox closes it too.
const mostChannels = 500

// The tunnels to all sandboxes on somebody else's machines, on the app server. It remembers nothing: after a restart the
// app server opens each one again.
type tunnels struct {
	proxy  *proxy
	unread *unread
	key    ssh.Signer
	// The authority's certificate, for the image that sandboxes start from.
	certificate string
	routes      *http.ServeMux
	// How often a tunnel that is up is asked whether it is alive, how long it has to answer, and how long one may be down
	// before it is given up, or connected early without being opened. A sandbox mostly starts in seconds.
	asks, silence, patience time.Duration

	mu  sync.Mutex
	all map[string]*tunnel
}

// runTunnels answers the app server on a Unix socket. The folder holds the authority and the key to every sandbox.
func runTunnels(folder, socket string) error {
	// The secrets pass through this process, so it must never be written to disk in a crash.
	if err := syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{}); err != nil {
		return err
	}
	authority, err := loadAuthority(filepath.Join(folder, "ca"))
	if err != nil {
		return err
	}
	certificate, err := os.ReadFile(filepath.Join(folder, "ca", "ca.crt"))
	if err != nil {
		return err
	}
	private, err := os.ReadFile(filepath.Join(folder, "ssh.key"))
	if err != nil {
		return err
	}
	key, err := ssh.ParsePrivateKey(private)
	if err != nil {
		return errors.New("the SSH key can't be read")
	}

	// Without them every address is refused.
	if _, err := net.InterfaceAddrs(); err != nil {
		return errors.New("this server's own addresses can't be read")
	}

	x := &proxy{authority: authority, allowed: public}
	x.connect = x.dial
	s := newTunnels(x, key, string(certificate))
	x.start(nil)

	if err := os.Remove(socket); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	// The service's group is the app server's.
	if err := os.Chmod(socket, 0o660); err != nil {
		return err
	}
	web := &http.Server{Handler: s.routes, ReadHeaderTimeout: 10 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	context.AfterFunc(ctx, func() { web.Close() })
	slog.Info("listening", "address", socket, "version", version)
	if err := web.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func newTunnels(x *proxy, key ssh.Signer, certificate string) *tunnels {
	x.book = newRuleBook(map[string]rules{})
	x.book.most, x.book.mostAll = tunnelMost, tunnelMostAll
	// A sandbox is some way off. At 25 ms, 256 KB gave a sixth of the speed.
	x.window = 1 << 20
	s := &tunnels{proxy: x, unread: &unread{most: mostUnread, uses: 3 * mostChannels, by: map[*incoming]*held{}}, key: key, certificate: certificate, routes: http.NewServeMux(), all: map[string]*tunnel{}, asks: 5 * time.Second, silence: 10 * time.Second, patience: 3 * time.Minute}
	handle(s.routes, "GET /v1/identity", s.identity)
	s.handle("PUT /v1/sandboxes/{id}/early", s.early)
	s.handle("PUT /v1/sandboxes/{id}", s.open)
	s.handle("PUT /v1/sandboxes/{id}/headers", s.setHeaders)
	s.handle("DELETE /v1/sandboxes/{id}", s.delete)
	for pattern, run := range guestRoutes {
		s.handle(pattern, func(w http.ResponseWriter, r *http.Request) error { return run(s.guest, w, r) })
	}
	return s
}

var tunnelID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func (s *tunnels) handle(pattern string, run handler) {
	handle(s.routes, pattern, func(w http.ResponseWriter, r *http.Request) error {
		if !tunnelID.MatchString(r.PathValue("id")) {
			return errInvalid
		}
		return run(w, r)
	})
}

// identity is what a sandbox must know: the key to let in, and the certificate to trust.
func (s *tunnels) identity(w http.ResponseWriter, _ *http.Request) error {
	answer(w, http.StatusOK, object{
		"sshKey": strings.TrimSpace(string(ssh.MarshalAuthorizedKey(s.key.PublicKey()))), "certificate": s.certificate,
	})
	return nil
}

// early connects to a sandbox that is starting, before its host key is known. Nothing is done over the connection until
// open says that it is the right one.
func (s *tunnels) early(w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		Chat    string `json:"chat"`
		Address string `json:"address"`
	}](w, r)
	if err != nil {
		return err
	}
	if _, _, err := net.SplitHostPort(request.Address); err != nil {
		return errInvalid
	}
	id := r.PathValue("id")
	chats.Store(id, request.Chat)
	s.mu.Lock()
	defer s.mu.Unlock()
	if t := s.all[id]; t == nil || t.address != request.Address {
		early := s.replace(id, request.Address, nil)
		time.AfterFunc(s.patience, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			select {
			case <-early.pinned:
			default:
				s.drop(early)
			}
		})
	}
	answer(w, http.StatusOK, object{})
	return nil
}

// open answers once the sandbox sends its connections to these hosts through the tunnel. The host key, or the gateway that
// the address is behind, comes from the API of whoever runs the sandbox, never from the sandbox.
func (s *tunnels) open(w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		Chat    string   `json:"chat"`
		Address string   `json:"address"`
		HostKey string   `json:"hostKey"`
		Gateway *gateway `json:"gateway"`
		Headers rules    `json:"headers"`
	}](w, r)
	if err != nil {
		return err
	}
	var key ssh.PublicKey
	if by := request.Gateway; by != nil {
		if !by.valid() || request.HostKey != "" {
			return errInvalid
		}
	} else if key, _, _, _, err = ssh.ParseAuthorizedKey([]byte(request.HostKey)); err != nil {
		return errInvalid
	}
	if !request.Headers.valid() {
		return errInvalid
	}
	if _, _, err := net.SplitHostPort(request.Address); err != nil {
		return errInvalid
	}
	id := r.PathValue("id")
	chats.Store(id, request.Chat)
	s.mu.Lock()
	// First, so that the sandbox never uses a tunnel without them.
	s.proxy.book.replace(id, request.Headers)
	hosts := s.proxy.book.hosts(id)
	t := s.all[id]
	if t == nil || t.address != request.Address || !t.pin(key, request.Gateway, hosts) {
		t = s.replace(id, request.Address, request.Gateway)
		t.pin(key, request.Gateway, hosts)
	}
	s.mu.Unlock()
	if err := t.setHosts(s.proxy.book); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	if _, err := t.wait(ctx); err != nil {
		return err
	}
	answer(w, http.StatusOK, object{})
	return nil
}

func (s *tunnels) setHeaders(w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		Headers rules `json:"headers"`
	}](w, r)
	if err != nil {
		return err
	}
	if !request.Headers.valid() {
		return errInvalid
	}
	id := r.PathValue("id")
	s.mu.Lock()
	t := s.all[id]
	if t != nil {
		s.proxy.book.replace(id, request.Headers)
	}
	s.mu.Unlock()
	if t == nil {
		return errPaused
	}
	if err := t.setHosts(s.proxy.book); err != nil {
		return err
	}
	answer(w, http.StatusOK, object{})
	return nil
}

func (s *tunnels) delete(w http.ResponseWriter, r *http.Request) error {
	s.mu.Lock()
	t := s.all[r.PathValue("id")]
	s.mu.Unlock()
	if t != nil {
		s.forget(t)
	}
	answer(w, http.StatusOK, object{})
	return nil
}

// replace starts a tunnel in place of the sandbox's last one. The caller holds the lock.
func (s *tunnels) replace(id, address string, by *gateway) *tunnel {
	if last := s.all[id]; last != nil {
		last.end()
	}
	ctx, end := context.WithCancel(context.Background())
	t := &tunnel{id: id, address: address, gateway: by, ctx: ctx, end: end, pinned: make(chan struct{}), up: make(chan struct{})}
	s.all[id] = t
	go s.keep(t)
	return t
}

// forget lets go of all that is kept for a tunnel that ended, unless another one has its place.
func (s *tunnels) forget(t *tunnel) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.drop(t)
}

// drop is forget for a caller that holds the lock.
func (s *tunnels) drop(t *tunnel) {
	t.end()
	if s.all[t.id] == t {
		delete(s.all, t.id)
		s.proxy.book.drop(t.id, true)
		chats.Delete(t.id)
	}
}

// guest is the helper of a sandbox that has a tunnel. Without one, nobody opened it since the sandbox or this service
// started.
func (s *tunnels) guest(id string) (guest, func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.all[id]
	if t == nil {
		return nil, nil, errPaused
	}
	return t.dialHelper, func() {}, nil
}
