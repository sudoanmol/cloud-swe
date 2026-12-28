package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"time"
)

type guestCall struct {
	Op        string `json:"op"`
	Path      string `json:"path,omitempty"`
	Command   string `json:"command,omitempty"`
	TimeoutMs int64  `json:"timeoutMs,omitempty"`
	Length    *int64 `json:"length,omitempty"`
	Max       int64  `json:"max,omitempty"`
}

type guestAnswer struct {
	OK      bool   `json:"ok"`
	Error   string `json:"error"`
	Message string `json:"message"`

	Length int64 `json:"length"`

	Name    string `json:"name"`
	Path    string `json:"path"`
	Kind    string `json:"kind"`
	Size    int64  `json:"size"`
	MtimeMs int64  `json:"mtimeMs"`

	ExitCode int    `json:"exitCode"`
	Stdout   string `json:"stdout"`

	Ended bool `json:"ended"`
}

// A guestConn is one call to sandbox-exec serve, whose first line has been answered.
type guestConn struct {
	net.Conn
	reader *bufio.Reader
	answer guestAnswer
}

func (c *guestConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

// A guest is sandbox-exec serve in one sandbox. It opens a new connection to it.
type guest func(ctx context.Context) (*guestConn, error)

// call makes one call. The call ends, and its connection closes, when ctx does. A call is never sent twice: the first
// one may have run.
func (g guest) call(ctx context.Context, call guestCall, body io.Reader) (*guestConn, error) {
	conn, err := g(ctx)
	if err != nil {
		// A tunnel that was replaced says `paused`, with which the app server opens it and asks again.
		return nil, errors.Join(err, errUnreachable)
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	fail := func(err error) (*guestConn, error) {
		stop()
		conn.Close()
		return nil, err
	}

	line, err := json.Marshal(call)
	if err != nil {
		return fail(err)
	}
	if _, err := conn.Write(append(line, '\n')); err != nil {
		return fail(errors.Join(errUnreachable, err))
	}
	if body != nil {
		if _, err := io.Copy(conn, body); err != nil {
			// Either the caller's upload broke off, or the helper refused the file early: then its answer is waiting.
			_ = conn.SetReadDeadline(time.Now().Add(time.Second))
		}
	}
	limit := maxAnswer
	if call.Op == "exec" {
		limit = maxOutput
	}
	answer, err := conn.readAnswer(limit)
	if err != nil {
		return fail(errors.Join(errUnreachable, err))
	}
	if !answer.OK {
		return fail(guestError(answer))
	}
	conn.answer = answer
	return conn, nil
}

// ask is a call whose answer is one line.
func (g guest) ask(ctx context.Context, timeout time.Duration, call guestCall, body io.Reader) (guestAnswer, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	conn, err := g.call(ctx, call, body)
	if err != nil {
		return guestAnswer{}, err
	}
	return conn.answer, conn.Close()
}

// How long a line of the helper may be. A path has up to 4 KB, a command's output up to 4 MB, and in JSON a byte can take
// six.
const (
	maxAnswer = 64 << 10
	maxOutput = 32 << 20
)

// readAnswer reads one line. Its errors don't say what was in it: a program in the sandbox can answer in the helper's place.
func (c *guestConn) readAnswer(limit int) (guestAnswer, error) {
	var answer guestAnswer
	var line []byte
	for {
		part, err := c.reader.ReadSlice('\n')
		line = append(line, part...)
		if err == nil {
			break
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return answer, err
		}
		if len(line) > limit {
			return answer, errors.New("the helper's answer is too long")
		}
	}
	if json.Unmarshal(line, &answer) != nil {
		return guestAnswer{}, errors.New("the helper's answer can't be read")
	}
	return answer, nil
}

func guestError(answer guestAnswer) error {
	switch answer.Error {
	case "not_found":
		return errNotFound
	case "invalid":
		return errInvalid
	case "too_large":
		return errTooLarge
	case "no_space":
		return errNoSpace
	}
	// Not its message: a program in the sandbox can say anything, and this is logged.
	return errFailed
}
