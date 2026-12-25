package main

import (
	"io"
	"net"
	"sync"
)

// The SSH library holds what a sandbox sends until it is read here, also when nothing ever reads it. Its limit is
// 2 MB for each channel, without the 48 bytes that every packet takes, so a channel full of single bytes takes 100 MB. So
// this counts for every tunnel what came in and wasn't read yet, with all that SSH adds. In memory that is a third more at
// most. When all tunnels together are past the limit, the one with the most is cut, and comes back with nothing. What SSH
// adds is never taken off again, so 10 million packets also cut a tunnel. In uploads, that is some 300 GB.
type unread struct {
	most int64

	mu  sync.Mutex
	all int64
	by  map[*incoming]int64
}

// An incoming is the connection of a tunnel.
type incoming struct {
	net.Conn
	unread *unread
}

func (u *unread) from(conn net.Conn) *incoming {
	in := &incoming{conn, u}
	u.mu.Lock()
	defer u.mu.Unlock()
	u.by[in] = 0
	return in
}

func (u *unread) forget(in *incoming) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.all -= u.by[in]
	delete(u.by, in)
}

func (u *unread) add(in *incoming, n int) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if _, known := u.by[in]; !known {
		return
	}
	u.by[in] += int64(n)
	u.all += int64(n)
	if u.all <= u.most {
		return
	}
	worst := in
	for one, held := range u.by {
		if held > u.by[worst] {
			worst = one
		}
	}
	u.all -= u.by[worst]
	delete(u.by, worst)
	worst.Close()
}

func (in *incoming) Read(p []byte) (int, error) {
	n, err := in.Conn.Read(p)
	in.unread.add(in, n)
	return n, err
}

// reader reads a channel of this connection.
func (in *incoming) reader(channel io.Reader) io.Reader { return counted{channel, in} }

type counted struct {
	io.Reader
	in *incoming
}

func (c counted) Read(p []byte) (int, error) {
	n, err := c.Reader.Read(p)
	c.in.unread.add(c.in, -n)
	return n, err
}
