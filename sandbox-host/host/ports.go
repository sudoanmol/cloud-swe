package main

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The sandbox, the port and the path there.
var portRoute = regexp.MustCompile(`^/v1/sandboxes/([0-9a-f-]{36})/ports/([0-9]{1,5})(/.*)$`)

// ports passes HTTP and WebSocket traffic to a server that listens in the sandbox, also one that listens on its own
// machine only.
func (s *server) ports(w http.ResponseWriter, r *http.Request, id, port, path string) {
	if err := s.port(w, r, id, port, path); err != nil {
		refuse(w, "ports", id, err)
	}
}

func (s *server) port(w http.ResponseWriter, r *http.Request, id, to, path string) error {
	h := s.host.Load()
	if h == nil {
		return errLocked
	}
	if err := h.mayCall(id); err != nil {
		return err
	}
	port, err := strconv.ParseUint(to, 10, 16)
	if err != nil || port == 0 {
		return errInvalid
	}
	unescaped, err := url.PathUnescape(path)
	if err != nil {
		return errInvalid
	}
	p, done, err := h.use(id)
	if err != nil {
		return err
	}
	defer done()

	var failed error
	passing := httputil.ReverseProxy{
		// It would repeat what the program there answered.
		ErrorLog:      silent,
		FlushInterval: -1,
		Transport: &http.Transport{
			DisableKeepAlives:  true,
			DisableCompression: true,
			// The program there decides how much it sends, and all sandboxes share this memory.
			MaxResponseHeaderBytes: maxHeaders,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return p.dialPort(ctx, int(port))
			},
		},
		Rewrite: func(p *httputil.ProxyRequest) {
			// Development servers refuse a host they don't know. The path goes on as it was written.
			host := fmt.Sprintf("localhost:%d", port)
			p.Out.URL = &url.URL{Scheme: "http", Host: host, Path: unescaped, RawPath: path, RawQuery: p.In.URL.RawQuery}
			p.Out.Host = host
			// It holds this server's own token.
			p.Out.Header.Del("Authorization")
			// Who called, from tailscale serve.
			maps.DeleteFunc(p.Out.Header, func(name string, _ []string) bool { return strings.HasPrefix(name, "Tailscale-") })
		},
		ModifyResponse: func(*http.Response) error {
			// What follows may last for hours, and the sandbox may sleep meanwhile. That ends the connection.
			done()
			return nil
		},
		ErrorHandler: func(_ http.ResponseWriter, _ *http.Request, err error) { failed = err },
	}
	passing.ServeHTTP(w, r)
	var known apiError
	if failed != nil && !errors.As(failed, &known) {
		// Without the error itself, which may repeat what the program there answered.
		return errUnreachable
	}
	return failed
}

// dialPort connects to a port in the VM. The connection outlives ctx; opening it doesn't.
func (p place) dialPort(ctx context.Context, port int) (net.Conn, error) {
	opening, giveUp := context.WithCancel(context.WithoutCancel(ctx))
	defer context.AfterFunc(ctx, giveUp)()
	defer time.AfterFunc(30*time.Second, giveUp).Stop()
	conn, err := p.callGuest(opening, guestCall{Op: "port", Port: port}, nil)
	if err != nil {
		giveUp()
		return nil, err
	}
	return conn, nil
}
