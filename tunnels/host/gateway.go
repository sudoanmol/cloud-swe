package main

import (
	"context"
	"net"
	"time"

	"golang.org/x/crypto/ssh"
)

// A gateway is the provider's own SSH server in front of its sandboxes, for one that gives none an address on the internet.
// The tunnel's SSH connection goes through a connection to it.
//
// Its host key and the token come from the provider's API. The token is good for one sandbox alone, so it says which one
// is at the far end, and the gateway is trusted to lead there: whoever runs it runs the sandbox too. The API gives no host
// key of the sandbox itself, so that isn't checked.
type gateway struct {
	Address string `json:"address"`
	// The user name to log in as. It is a secret: with it, anybody gets in.
	Token string `json:"token"`
	// What `ssh` shows of a host key: SHA256 and the hash.
	Fingerprint string `json:"fingerprint"`
}

func (g *gateway) valid() bool {
	_, _, err := net.SplitHostPort(g.Address)
	return err == nil && g.Token != "" && g.Fingerprint != ""
}

// A farther connection goes through one to a gateway, which ends with it.
type farther struct {
	net.Conn
	gateway *ssh.Client
}

func (f farther) Close() error { return f.gateway.Close() }

// through connects to an address that the sandbox itself listens on. It takes over conn.
func (g *gateway) through(conn net.Conn, address string) (net.Conn, error) {
	other := false
	// Without a method to log in with, the library tries `none`, and the name is enough.
	secure, offered, requests, err := ssh.NewClientConn(conn, g.Address, &ssh.ClientConfig{
		User:              g.Token,
		HostKeyAlgorithms: []string{ssh.KeyAlgoED25519},
		HostKeyCallback: func(_ string, _ net.Addr, key ssh.PublicKey) error {
			if ssh.FingerprintSHA256(key) != g.Fingerprint {
				other = true
				return errHostKey
			}
			return nil
		},
	})
	if other {
		return nil, errHostKey
	}
	if err != nil {
		return nil, errToken
	}
	// It refuses every channel that the gateway opens.
	client := ssh.NewClient(secure, offered, requests)
	inner, err := client.Dial("tcp", address)
	if err != nil {
		client.Close()
		return nil, errNoAnswer
	}
	return farther{inner, client}, nil
}

// reach connects to the sandbox's SSH server. A connection through a gateway takes no deadlines, so who waits on one closes
// it when that takes too long.
func (s *tunnels) reach(t *tunnel, limit time.Duration) (net.Conn, error) {
	dialing, cancel := context.WithTimeout(t.ctx, limit)
	defer cancel()
	t.mu.Lock()
	by := t.gateway
	t.mu.Unlock()
	address := t.address
	if by != nil {
		address = by.Address
	}
	conn, err := s.proxy.connect(dialing, "tcp4", address)
	if err == errRefused {
		return nil, errRefused
	}
	if err != nil {
		return nil, errNoAnswer
	}
	if by == nil {
		return conn, nil
	}
	defer context.AfterFunc(t.ctx, func() { conn.Close() })()
	late := time.AfterFunc(loginTime(limit), func() { conn.Close() })
	defer late.Stop()
	inner, err := by.through(conn, t.address)
	if err != nil {
		conn.Close()
		return nil, err
	}
	return inner, nil
}
