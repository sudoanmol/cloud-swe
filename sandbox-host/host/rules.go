package main

import (
	"maps"
	"net"
	"net/http"
	"regexp"
	"slices"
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

// A load is what sandboxes have open at the proxy.
type load struct {
	// With the connections whose host isn't known yet.
	conns int
	// Requests that have no whole answer yet. One HTTP/2 connection carries many.
	requests int
	// Those of them that may hold much of their answer (proxy.transport).
	large int
}

// What one VM may have open, and all of them together. An open request holds up to 0.9 MB: 256 KB of its answer and as
// much of its body, 512 KB on the way out, and its headers. A large one holds 4 MB, and a connection 0.1 MB, with its
// own to the host. So all of it is about 3 GB, and the service may take 4 (../deploy/cswe-host.service).
var (
	most    = load{conns: 1000, requests: 250, large: 16}
	mostAll = load{conns: 8000, requests: 2000, large: 128}
)

// A ruleBook holds every sandbox's current rules and what it has open, so that a change reaches both at once.
type ruleBook struct {
	mu    sync.Mutex
	rules map[string]rules
	conns map[string]map[net.Conn]string
	loads map[string]*load
	all   load
	// What one sandbox may have open, and all of them together.
	most, mostAll load
}

func newRuleBook(saved map[string]rules) *ruleBook {
	return &ruleBook{rules: saved, conns: map[string]map[net.Conn]string{}, loads: map[string]*load{}, most: most, mostAll: mostAll}
}

func (b *ruleBook) find(sandbox, host string) map[string]string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.rules[sandbox][host]
}

// hosts are those that have a rule, in order.
func (b *ruleBook) hosts(sandbox string) []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return slices.Sorted(maps.Keys(b.rules[sandbox]))
}

// add changes what a sandbox has open, up for 1 and down for -1. The caller holds the lock.
func (b *ruleBook) add(sandbox string, by int, more load) {
	l := b.loads[sandbox]
	if l == nil {
		l = &load{}
		b.loads[sandbox] = l
	}
	for _, l := range []*load{l, &b.all} {
		l.conns += by * more.conns
		l.requests += by * more.requests
		l.large += by * more.large
	}
	if *l == (load{}) {
		delete(b.loads, sandbox)
	}
}

// has is what a sandbox has open. The caller holds the lock.
func (b *ruleBook) has(sandbox string) load {
	if l := b.loads[sandbox]; l != nil {
		return *l
	}
	return load{}
}

// arrive counts a new connection, and says false when there are too many. open and closed follow it.
func (b *ruleBook) arrive(sandbox string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.has(sandbox).conns >= b.most.conns || b.all.conns >= b.mostAll.conns {
		return false
	}
	b.add(sandbox, 1, load{conns: 1})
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
	b.add(sandbox, -1, load{conns: 1})
	delete(b.conns[sandbox], conn)
	if len(b.conns[sandbox]) == 0 {
		delete(b.conns, sandbox)
	}
}

// ask counts a new request, and says false when there are too many. Its answer may be a large one while the sandbox has
// few of those. The caller calls answered at the end of a request that was let in.
func (b *ruleBook) ask(sandbox string) (given load, ok bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	has := b.has(sandbox)
	if has.requests >= b.most.requests || b.all.requests >= b.mostAll.requests {
		return given, false
	}
	given.requests = 1
	if has.large < b.most.large && b.all.large < b.mostAll.large {
		given.large = 1
	}
	b.add(sandbox, 1, given)
	return given, true
}

func (b *ruleBook) answered(sandbox string, given load) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.add(sandbox, -1, given)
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
