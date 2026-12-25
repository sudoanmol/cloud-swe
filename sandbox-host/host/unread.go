package main

import (
	"io"
	"net"
	"sync"
	"sync/atomic"
)

// The SSH library holds what a sandbox sends until it is read here, also when nothing ever reads it. Its limit is
// 2 MB for each channel, without the 48 bytes that every packet takes, so a channel full of single bytes takes 100 MB. So
// this counts for every tunnel what came in and wasn't read yet, with all that SSH adds. In memory that is a third more at
// most. When all tunnels together are past the limit, the one with the most is cut, and comes back with nothing. What SSH
// adds is taken off once nothing uses a channel of the tunnel any more. Then nothing is unread: what a channel held went
// with it, and the library drops what comes for one that isn't open.
type unread struct {
	most int64
	// How many uses one tunnel may have.
	uses int

	mu  sync.Mutex
	all int64
	by  map[*incoming]*held
}

// What a tunnel holds, and how many uses its channels have.
type held struct {
	bytes int64
	uses  int
}

// An incoming is the connection of a tunnel.
type incoming struct {
	net.Conn
	unread *unread
	// Whether it was cut for what it held.
	tooMuch atomic.Bool
}

func (u *unread) from(conn net.Conn) *incoming {
	in := &incoming{Conn: conn, unread: u}
	u.mu.Lock()
	defer u.mu.Unlock()
	u.by[in] = &held{}
	return in
}

func (u *unread) forget(in *incoming) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if h := u.by[in]; h != nil {
		u.all -= h.bytes
		delete(u.by, in)
	}
}

func (u *unread) add(in *incoming, n int) {
	u.mu.Lock()
	defer u.mu.Unlock()
	mine := u.by[in]
	if mine == nil {
		return
	}
	mine.bytes += int64(n)
	u.all += int64(n)
	if u.all <= u.most {
		return
	}
	worst := in
	for one, h := range u.by {
		if h.bytes > u.by[worst].bytes {
			worst = one
		}
	}
	u.cut(worst)
}

// cut ends a tunnel that holds too much. The caller holds the lock.
func (u *unread) cut(in *incoming) {
	u.all -= u.by[in].bytes
	delete(u.by, in)
	in.tooMuch.Store(true)
	in.Close()
}

func (in *incoming) Read(p []byte) (int, error) {
	n, err := in.Conn.Read(p)
	in.unread.add(in, n)
	return n, err
}

// Write never fails, and ends the connection instead, which the library then learns by reading. Told by a write, it gives
// up a channel that it is just accepting, whose requests nobody can read then. They would hold it for ever, with all that
// is unread.
func (in *incoming) Write(p []byte) (int, error) {
	if _, err := in.Conn.Write(p); err != nil {
		in.Conn.Close()
	}
	return len(p), nil
}

// use is called with 3 before a channel opens, and with -1 when one of these is done with it: the reader of its requests,
// which go on until both sides have closed it, the reader of its data, and the writer.
func (in *incoming) use(n int) {
	u := in.unread
	u.mu.Lock()
	defer u.mu.Unlock()
	h := u.by[in]
	if h == nil {
		return
	}
	h.uses += n
	if h.uses == 0 {
		u.all -= h.bytes
		h.bytes = 0
	}
	if h.uses > u.uses {
		u.cut(in)
	}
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
