package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"math/rand/v2"
	"net"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"
)

// A tunnel is an SSH connection to one sandbox on somebody else's machine. This server opens it, and everything between
// the two goes through it: the calls to the helper, and back here the sandbox's connections to hosts that have a rule.
//
// The far end is the sandbox, where the agent is root, so nothing it says is trusted. Which sandbox a connection comes
// from is the tunnel it came through. What a channel says about itself isn't even read.
type tunnel struct {
	id, address string
	ctx         context.Context
	end         context.CancelFunc
	// Closed when hostKey is set, or gateway. Until then the connection is made, but nothing is done over it.
	pinned chan struct{}

	// Held while the sandbox is told something. Before mu, when both are needed.
	telling sync.Mutex

	mu sync.Mutex
	// How the sandbox is reached, unless at an address of its own. A newer token takes the place of the last one.
	gateway *gateway
	// Which key the sandbox must have. Behind a gateway it is nil.
	hostKey ssh.PublicKey
	// The hosts that have a rule, and the port in the sandbox where connections to them go in.
	hosts []string
	port  uint32
	// Nil while the tunnel is down. Closed is what up is while it isn't.
	client *line
	up     chan struct{}
}

// A line is the connection of a tunnel that is up.
type line struct {
	ssh.Conn
	in *incoming
}

const (
	// The helper's socket, which is there only while the sandbox sends connections to hosts with a rule in here.
	helperSocket = "/run/cswe/exec"
	// Tells the sandbox about the tunnel, and ends when helperSocket is there (../guest/src/up.rs).
	upCommand = "sudo /usr/local/bin/tunnels-guest up"

	// Above the ports that Linux gives to programs, and the few that people pick.
	firstPort, ports = 61_100, 4_000

	setupTime = 20 * time.Second
)

var (
	errNoAnswer = errors.New("no answer")
	errLogin    = errors.New("no login")
	errToken    = errors.New("the gateway lets nobody in")
	errHostKey  = errors.New("another host key")
	errSetup    = errors.New("not set up")
	errLost     = errors.New("connection lost")
	errTooMuch  = errors.New("left too much open or unread")
	errStuck    = errors.New("connection doesn't end")
)

// pin says which host key the sandbox has, or which gateway knows it, and returns false when the tunnel is for another one.
// From the first time on the tunnel is used, so that brings the hosts too.
func (t *tunnel) pin(key ssh.PublicKey, by *gateway, hosts []string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	select {
	case <-t.pinned:
		if by == nil || t.gateway == nil {
			return by == nil && t.gateway == nil && sameKey(t.hostKey, key)
		}
		same := t.gateway.Address == by.Address
		if same {
			t.gateway = by
		}
		return same
	default:
	}
	t.hostKey, t.gateway, t.hosts = key, by, hosts
	close(t.pinned)
	return true
}

func sameKey(a, b ssh.PublicKey) bool { return bytes.Equal(a.Marshal(), b.Marshal()) }

// keep holds the tunnel up until it ends, or was down for too long.
func (s *tunnels) keep(t *tunnel) {
	defer s.forget(t)
	limit, pause := 350*time.Millisecond, 50*time.Millisecond
	// A gateway is always there, and further off. It is asked only once the sandbox runs, and retries quickly at first
	// while the sandbox's SSH server finishes starting.
	t.mu.Lock()
	isGateway := t.gateway != nil
	if isGateway {
		limit, pause = 5*time.Second, 100*time.Millisecond
	}
	t.mu.Unlock()
	// For an early tunnel, pinning the host key wakes a sleeping retry at once, because the provider has just confirmed the
	// sandbox is ready and added the key.
	var pinned <-chan struct{}
	select {
	case <-t.pinned:
	default:
		pinned = t.pinned
	}
	var said error
	for began, lastUp := time.Now(), time.Now(); ; {
		wasUp, err := s.connect(t, limit)
		if t.ctx.Err() != nil && err != errStuck {
			return
		}
		if wasUp {
			lastUp = time.Now()
		}
		// Once for each reason. Many tries fail for the same one.
		if wasUp || err != said {
			slog.Warn("tunnel", "sandbox", t.id, "state", "down", "reason", err)
			said = err
		}
		// The app server gets a new token for the next one.
		if time.Since(lastUp) > s.patience || err == errStuck || err == errToken {
			slog.Warn("tunnel", "sandbox", t.id, "state", "given up", "reason", err)
			return
		}
		// A sandbox that is just starting drops what comes too early, and TCP would send that again only after a second.
		if wasUp || errors.Is(err, errSetup) || time.Since(began) > setupTime {
			limit, pause = 5*time.Second, time.Second
		}
		select {
		case <-t.ctx.Done():
			return
		case <-pinned:
			pinned = nil
			if !wasUp && !isGateway {
				limit, pause = 350*time.Millisecond, 50*time.Millisecond
			}
		case <-time.After(pause):
		}
	}
}

// loginTime is how long a login may take, by how long a connection may.
func loginTime(limit time.Duration) time.Duration { return min(10*limit, 10*time.Second) }

// connect makes the connection and holds it until it breaks. Its errors are our own words, because they are logged.
func (s *tunnels) connect(t *tunnel, limit time.Duration) (wasUp bool, err error) {
	conn, err := s.reach(t, limit)
	if err != nil {
		return false, err
	}
	defer conn.Close()
	defer context.AfterFunc(t.ctx, func() { conn.Close() })()
	in := s.unread.from(conn)
	defer s.unread.forget(in)

	var seen ssh.PublicKey
	// A login takes a few round trips. One that began while the sandbox started may never be answered.
	late := time.AfterFunc(loginTime(limit), func() { conn.Close() })
	defer late.Stop()
	secure, offered, requests, err := ssh.NewClientConn(in, t.address, &ssh.ClientConfig{
		// The sandbox's end changes the session's keys. If this one began it and got no answer, the library would wait for
		// ever, also after the connection has closed.
		Config:            ssh.Config{RekeyThreshold: math.MaxInt64},
		User:              "user",
		Auth:              []ssh.AuthMethod{ssh.PublicKeys(s.key)},
		HostKeyAlgorithms: []string{ssh.KeyAlgoED25519},
		// Also asked when the two change their session's keys.
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			t.mu.Lock()
			defer t.mu.Unlock()
			if t.hostKey != nil && !sameKey(t.hostKey, key) || seen != nil && !sameKey(seen, key) {
				return errHostKey
			}
			seen = key
			return nil
		},
	})
	if errors.Is(err, errHostKey) {
		return false, errHostKey
	}
	if err != nil {
		return false, errLogin
	}
	if !late.Stop() {
		return false, errLogin
	}
	broken := make(chan struct{})
	go func() {
		_ = secure.Wait()
		close(broken)
	}()
	defer func() {
		conn.Close()
		select {
		case <-broken:
			if in.tooMuch.Load() {
				err = errTooMuch
			}
		case <-time.After(10 * time.Second):
			// What it holds stays, so there is no next try before somebody asks for the sandbox.
			err = errStuck
		}
	}()
	// Both are read from the start and to the end, or the library stands still.
	go ssh.DiscardRequests(requests)
	var proven atomic.Bool
	go s.receive(t.id, in, offered, &proven)
	select {
	case <-t.pinned:
	case <-broken:
		return false, errLost
	}
	t.mu.Lock()
	right := t.gateway != nil || sameKey(t.hostKey, seen)
	t.mu.Unlock()
	if !right {
		return false, errHostKey
	}

	proven.Store(true)
	client := &line{secure, in}
	if err := t.begin(client); err != nil {
		return false, err
	}
	slog.Info("tunnel", "sandbox", t.id, "state", "up")
	defer func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		t.client, t.up = nil, make(chan struct{})
	}()
	for {
		select {
		case <-broken:
			return true, errLost
		case <-time.After(s.asks):
		}
		answered := make(chan struct{})
		go func() {
			if _, _, err := client.SendRequest("keepalive@openssh.com", true, nil); err == nil {
				close(answered)
			}
		}()
		select {
		case <-answered:
		case <-broken:
		case <-time.After(s.silence):
			return true, errLost
		}
	}
}

// begin asks for the one way back, and has the sandbox use it.
func (t *tunnel) begin(client *line) error {
	t.telling.Lock()
	defer t.telling.Unlock()
	defer time.AfterFunc(setupTime, func() { client.Close() }).Stop()
	// Another one each time: the sandbox may still hold the last one's.
	port := firstPort + rand.Uint32N(ports)
	listening := make(chan bool, 1)
	go func() {
		ok, _, err := client.SendRequest("tcpip-forward", true, ssh.Marshal(struct {
			Address string
			Port    uint32
		}{"127.0.0.1", port}))
		listening <- ok && err == nil
	}()
	t.mu.Lock()
	t.port = port
	t.mu.Unlock()
	if err := t.tell(client); err != nil {
		return err
	}
	if !<-listening {
		return errSetup
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.client = client
	close(t.up)
	return nil
}

// tell gives the sandbox the port and the hosts, and returns once it goes by them. The caller holds telling.
//
// They are sent only when the sandbox's program is next in line to pass them on. So one that is slow, and still runs when
// the next tunnel is there, never has the last one's to pass on after it.
func (t *tunnel) tell(client *line) error {
	defer time.AfterFunc(setupTime, func() { client.Close() }).Stop()
	t.mu.Lock()
	line, err := json.Marshal(map[string]any{"port": t.port, "hosts": append([]string{}, t.hosts...)})
	t.mu.Unlock()
	if err != nil {
		return err
	}
	client.in.use(3)
	channel, requests, err := client.OpenChannel("session", nil)
	if err != nil {
		client.in.use(-3)
		return errLost
	}
	defer client.in.use(-1)
	defer channel.Close()
	ready := make(chan bool, 1)
	go func() {
		// The files that its shell reads first may print something too. All of it is read to the end.
		said := client.in.reader(channel)
		lines, found := bufio.NewScanner(said), false
		for !found && lines.Scan() {
			found = lines.Text() == "ready"
		}
		ready <- found
		_, _ = io.Copy(io.Discard, said)
		client.in.use(-1)
	}()
	well := make(chan bool, 1)
	go func() {
		status := []byte("none")
		// To the end, whatever comes: the library stands still when nobody reads these. Its own Run stops too early.
		for r := range requests {
			if r.Type == "exit-status" {
				status = r.Payload
			}
			_ = r.Reply(false, nil)
		}
		client.in.use(-1)
		well <- bytes.Equal(status, make([]byte, 4))
	}()
	if started, err := channel.SendRequest("exec", true, ssh.Marshal(struct{ Command string }{upCommand})); err != nil || !started {
		return errSetup
	}
	if !<-ready {
		return errSetup
	}
	if _, err := channel.Write(append(line, '\n')); err != nil {
		return errSetup
	}
	_ = channel.CloseWrite()
	if !<-well {
		return errSetup
	}
	return nil
}

// setHosts makes the hosts that have a rule now the ones whose connections come here. While the tunnel is down, they are
// told when it is back.
func (t *tunnel) setHosts(book *ruleBook) error {
	t.telling.Lock()
	defer t.telling.Unlock()
	hosts := book.hosts(t.id)
	t.mu.Lock()
	client, same := t.client, slices.Equal(t.hosts, hosts)
	t.hosts = hosts
	t.mu.Unlock()
	if client == nil || same {
		return nil
	}
	if err := t.tell(client); err != nil {
		// The next connection starts with telling them.
		client.Close()
		return errors.Join(errUnreachable, err)
	}
	return nil
}

// wait returns the connection as soon as there is one.
func (t *tunnel) wait(ctx context.Context) (*line, error) {
	for {
		t.mu.Lock()
		client, up := t.client, t.up
		t.mu.Unlock()
		if client != nil {
			return client, nil
		}
		select {
		case <-up:
		case <-ctx.Done():
			return nil, errUnreachable
		case <-t.ctx.Done():
			return nil, errPaused
		}
	}
}

// receive takes the channels that the sandbox opens until the connection ends. There is one kind: a connection to a
// host with a rule, from the port that begin asked for. Nothing else is accepted, such as a shell, an agent of keys or a
// connection to this server, and nothing at all before the sandbox is proven to be the right one.
func (s *tunnels) receive(id string, in *incoming, offered <-chan ssh.NewChannel, proven *atomic.Bool) {
	var open atomic.Int64
	ctx, end := context.WithCancel(context.Background())
	defer end()
	for one := range offered {
		if one.ChannelType() != "forwarded-tcpip" || !proven.Load() {
			_ = one.Reject(ssh.Prohibited, "")
			continue
		}
		// Counted until the sandbox has closed its end too, because until then it can fill the channel's buffer.
		if open.Load() >= int64(s.proxy.book.most.conns) {
			_ = one.Reject(ssh.ResourceShortage, "")
			continue
		}
		in.use(3)
		channel, requests, err := one.Accept()
		if err != nil {
			in.use(-3)
			continue
		}
		open.Add(1)
		go func() {
			ssh.DiscardRequests(requests)
			in.use(-1)
			open.Add(-1)
		}()
		go func() {
			// For a host without a rule nobody answers. The sandbox connects to those itself.
			if untouched := s.proxy.take(ctx, id, piped(channel, in)); untouched != nil {
				untouched.Close()
			}
		}()
	}
}

// piped gives a channel what a connection has: deadlines, and a Close that ends every call at once.
func piped(channel ssh.Channel, in *incoming) net.Conn {
	ours, theirs := net.Pipe()
	go func() {
		defer in.use(-1)
		reader := in.reader(channel)
		_, _ = io.Copy(theirs, reader)
		theirs.Close()
		// What is left when the other side has closed first would count as unread for as long as the tunnel lives.
		_, _ = io.Copy(io.Discard, reader)
	}()
	go func() {
		defer in.use(-1)
		_, _ = io.Copy(channel, theirs)
		// The other side may have stopped reading because it has answered already.
		_, _ = io.Copy(io.Discard, theirs)
		theirs.Close()
		channel.Close()
	}()
	return ours
}

// dialHelper connects to the helper's socket. When nobody is there, because the agent ended the helper, it is started
// again first.
func (t *tunnel) dialHelper(ctx context.Context) (*guestConn, error) {
	soon, cancel := context.WithTimeout(ctx, setupTime)
	defer cancel()
	client, err := t.wait(soon)
	if err != nil {
		return nil, err
	}
	conn, err := openSocket(soon, client)
	var refused *ssh.OpenChannelError
	if errors.As(err, &refused) {
		t.telling.Lock()
		err = t.tell(client)
		t.telling.Unlock()
		if err == nil {
			conn, err = openSocket(soon, client)
		}
	}
	if err != nil {
		return nil, errLost
	}
	return &guestConn{Conn: conn, reader: bufio.NewReader(conn)}, nil
}

func openSocket(ctx context.Context, client *line) (net.Conn, error) {
	type opened struct {
		conn net.Conn
		err  error
	}
	done := make(chan opened, 1)
	go func() {
		client.in.use(3)
		// The message of `direct-streamlocal`: the path, and two fields that mean nothing.
		channel, requests, err := client.OpenChannel("direct-streamlocal@openssh.com", ssh.Marshal(struct {
			Path, Nothing string
			Zero          uint32
		}{Path: helperSocket}))
		if err != nil {
			client.in.use(-3)
			done <- opened{err: err}
			return
		}
		go func() {
			ssh.DiscardRequests(requests)
			client.in.use(-1)
		}()
		done <- opened{conn: piped(channel, client.in)}
	}()
	select {
	case o := <-done:
		return o.conn, o.err
	case <-ctx.Done():
		go func() {
			if late := <-done; late.err == nil {
				late.conn.Close()
			}
		}()
		return nil, ctx.Err()
	}
}
