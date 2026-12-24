package main

import (
	"net"
	"net/http"
	"regexp"
	"sync"

	"golang.org/x/net/http/httpguts"
)

// Rules are the headers to set, by exact host. The values are secrets: they are never logged.
type rules map[string]map[string]string

var hostPattern = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$`)

// These say how a request travels or where to, which the proxy decides itself.
var reserved = map[string]bool{
	"Host": true, "Connection": true, "Content-Length": true, "Transfer-Encoding": true, "Upgrade": true, "Te": true,
	"Trailer": true, "Keep-Alive": true, "Proxy-Connection": true,
}

func (r rules) valid() bool {
	for host, headers := range r {
		if !hostPattern.MatchString(host) || len(headers) == 0 {
			return false
		}
		for name, value := range headers {
			if !httpguts.ValidHeaderFieldName(name) || !httpguts.ValidHeaderFieldValue(value) || reserved[http.CanonicalHeaderKey(name)] {
				return false
			}
		}
	}
	return true
}

// loses is whether a header that was set in one version isn't in the next.
func loses(old, next map[string]string) bool {
	left := map[string]bool{}
	for name := range next {
		left[http.CanonicalHeaderKey(name)] = true
	}
	for name := range old {
		if !left[http.CanonicalHeaderKey(name)] {
			return true
		}
	}
	return false
}

// A ruleBook holds every sandbox's current rules and its open connections, so that a change reaches both at once.
type ruleBook struct {
	mu    sync.Mutex
	rules map[string]rules
	conns map[string]map[net.Conn]string
	// The connections of each sandbox, with those whose host isn't known yet.
	count map[string]int
	// The requests of each sandbox that have no whole answer yet. One HTTP/2 connection carries many.
	requests map[string]int
}

// A browser or a package manager opens far fewer. All sandboxes share the memory that these take.
const (
	maxConns    = 1000
	maxRequests = 1000
)

func newRuleBook(saved map[string]rules) *ruleBook {
	return &ruleBook{rules: saved, conns: map[string]map[net.Conn]string{}, count: map[string]int{}, requests: map[string]int{}}
}

func (b *ruleBook) find(sandbox, host string) map[string]string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.rules[sandbox][host]
}

// arrive counts a new connection, and says false when the sandbox has too many. open and closed follow it.
func (b *ruleBook) arrive(sandbox string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.count[sandbox] == maxConns {
		return false
	}
	b.count[sandbox]++
	return true
}

// open notes a connection to a host, and returns whether the host has a rule now. No change can come in between.
func (b *ruleBook) open(sandbox, host string, conn net.Conn) (ruled bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.conns[sandbox] == nil {
		b.conns[sandbox] = map[net.Conn]string{}
	}
	b.conns[sandbox][conn] = host
	return b.rules[sandbox][host] != nil
}

func (b *ruleBook) closed(sandbox string, conn net.Conn) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if _, open := b.conns[sandbox][conn]; !open {
		return
	}
	if b.count[sandbox]--; b.count[sandbox] == 0 {
		delete(b.count, sandbox)
	}
	delete(b.conns[sandbox], conn)
	if len(b.conns[sandbox]) == 0 {
		delete(b.conns, sandbox)
	}
}

// ask counts a new request, and says false when the sandbox has too many. answered follows it.
func (b *ruleBook) ask(sandbox string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.requests[sandbox] == maxRequests {
		return false
	}
	b.requests[sandbox]++
	return true
}

func (b *ruleBook) answered(sandbox string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.requests[sandbox]--; b.requests[sandbox] == 0 {
		delete(b.requests, sandbox)
	}
}

// replace makes the rules the current ones. It ends connections to a host that loses a header, so a removed key stops at
// once, and the untouched ones to a host that gets its first rule. Where only a value changes they go on: a long push
// must survive a new GitHub token.
func (b *ruleBook) replace(sandbox string, next rules) {
	b.mu.Lock()
	defer b.mu.Unlock()
	old := b.rules[sandbox]
	b.rules[sandbox] = next
	for conn, host := range b.conns[sandbox] {
		before, after := old[host], next[host]
		if loses(before, after) || (before == nil && after != nil) {
			conn.Close()
		}
	}
}

// drop ends every connection of a sandbox. Its rules stay unless it is gone for good.
func (b *ruleBook) drop(sandbox string, gone bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if gone {
		delete(b.rules, sandbox)
	}
	for conn := range b.conns[sandbox] {
		conn.Close()
	}
}
