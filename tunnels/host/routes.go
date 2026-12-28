package main

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type object = map[string]any

const (
	maxFileBytes = 64 << 20
	maxBodyBytes = 1 << 20
	// The longest a short command may run.
	maxExec = 10 * time.Minute
	// The longest output of one, in characters.
	maxStdout = 4 << 20
)

// A finder is how a call reaches sandbox-exec serve in its sandbox. The sandbox stays as it is until done has run.
type finder func(id string) (g guest, done func(), err error)

// guestRoutes are the calls that sandbox-exec serve answers.
var guestRoutes = map[string]func(find finder, w http.ResponseWriter, r *http.Request) error{
	"GET /v1/sandboxes/{id}/file":       readFile,
	"PUT /v1/sandboxes/{id}/file":       writeFile,
	"GET /v1/sandboxes/{id}/info":       fileInfo,
	"POST /v1/sandboxes/{id}/directory": makeDirectory,
	"POST /v1/sandboxes/{id}/commands":  startCommand,
	"POST /v1/sandboxes/{id}/exec":      runCommand,
}

type handler func(w http.ResponseWriter, r *http.Request) error

func handle(routes *http.ServeMux, pattern string, run handler) {
	routes.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		if err := run(w, r); err != nil {
			refuse(w, pattern, r.PathValue("id"), err)
		}
	})
}

func refuse(w http.ResponseWriter, call, id string, err error) {
	var known apiError
	if !errors.As(err, &known) {
		known = errFailed
	}
	// Only our own failures are worth a line. None of these errors repeats a path, a command or a body.
	if known.status >= 500 && known != errNoMemory {
		slog.Error("call failed", "call", call, "sandbox", id, "error", err)
	}
	answer(w, known.status, object{"error": known.code})
}

func answer(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func body[T any](w http.ResponseWriter, r *http.Request) (T, error) {
	var value T
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		return value, errInvalid
	}
	return value, nil
}

// filePath reads which file a call is about, and how large it may be.
func filePath(r *http.Request) (path string, limit int64, err error) {
	query := r.URL.Query()
	path = query.Get("path")
	limit = maxFileBytes
	if given := query.Get("maxBytes"); given != "" {
		if limit, err = strconv.ParseInt(given, 10, 64); err != nil || limit < 0 || limit > maxFileBytes {
			return "", 0, errInvalid
		}
	}
	if path == "" || strings.ContainsRune(path, 0) {
		return "", 0, errInvalid
	}
	return path, limit, nil
}

func readFile(find finder, w http.ResponseWriter, r *http.Request) error {
	path, limit, err := filePath(r)
	if err != nil {
		return err
	}
	g, done, err := find(r.PathValue("id"))
	if err != nil {
		return err
	}
	defer done()
	file, err := g.call(r.Context(), guestCall{Op: "read", Path: path, Max: limit}, nil)
	if err != nil {
		return err
	}
	defer file.Close()
	if file.answer.Length < 0 || file.answer.Length > limit {
		return errTooLarge
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(file.answer.Length, 10))
	_, _ = io.CopyN(w, file, file.answer.Length)
	return nil
}

func writeFile(find finder, w http.ResponseWriter, r *http.Request) error {
	path, limit, err := filePath(r)
	if err != nil {
		return err
	}
	if r.ContentLength < 0 {
		return errInvalid
	}
	if r.ContentLength > limit {
		return errTooLarge
	}
	g, done, err := find(r.PathValue("id"))
	if err != nil {
		return err
	}
	defer done()
	call := guestCall{Op: "write", Path: path, Length: &r.ContentLength}
	if _, err := g.ask(r.Context(), 5*time.Minute, call, r.Body); err != nil {
		return err
	}
	answer(w, http.StatusOK, object{})
	return nil
}

func fileInfo(find finder, w http.ResponseWriter, r *http.Request) error {
	path, _, err := filePath(r)
	if err != nil {
		return err
	}
	g, done, err := find(r.PathValue("id"))
	if err != nil {
		return err
	}
	defer done()
	file, err := g.ask(r.Context(), 30*time.Second, guestCall{Op: "info", Path: path}, nil)
	if err != nil {
		return err
	}
	answer(w, http.StatusOK, object{
		"name": file.Name, "path": file.Path, "kind": file.Kind, "size": file.Size, "mtimeMs": file.MtimeMs,
	})
	return nil
}

func makeDirectory(find finder, w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		Path string `json:"path"`
	}](w, r)
	if err != nil {
		return err
	}
	if request.Path == "" {
		return errInvalid
	}
	g, done, err := find(r.PathValue("id"))
	if err != nil {
		return err
	}
	defer done()
	if _, err := g.ask(r.Context(), 30*time.Second, guestCall{Op: "mkdir", Path: request.Path}, nil); err != nil {
		return err
	}
	answer(w, http.StatusOK, object{})
	return nil
}

func startCommand(find finder, w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		Command string `json:"command"`
	}](w, r)
	if err != nil {
		return err
	}
	if request.Command == "" {
		return errInvalid
	}
	g, done, err := find(r.PathValue("id"))
	if err != nil {
		return err
	}
	defer done()
	running, err := g.call(r.Context(), guestCall{Op: "start", Command: request.Command}, nil)
	if err != nil {
		return err
	}
	defer running.Close()
	w.Header().Set("Content-Type", "application/x-ndjson")
	lines := json.NewEncoder(w)
	_ = lines.Encode(object{"started": true})
	if err := http.NewResponseController(w).Flush(); err != nil {
		return nil
	}
	done()
	if end, err := running.readAnswer(maxAnswer); err == nil && end.Ended {
		_ = lines.Encode(object{"ended": true})
	}
	return nil
}

func runCommand(find finder, w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		Command   string `json:"command"`
		TimeoutMs int64  `json:"timeoutMs"`
	}](w, r)
	if err != nil {
		return err
	}
	timeout := time.Duration(request.TimeoutMs) * time.Millisecond
	if request.Command == "" || timeout <= 0 || timeout > maxExec {
		return errInvalid
	}
	g, done, err := find(r.PathValue("id"))
	if err != nil {
		return err
	}
	defer done()
	call := guestCall{Op: "exec", Command: request.Command, TimeoutMs: request.TimeoutMs}
	ran, err := g.ask(r.Context(), timeout+10*time.Second, call, nil)
	if err != nil {
		return err
	}
	if utf8.RuneCountInString(ran.Stdout) > maxStdout {
		return errTooLarge
	}
	answer(w, http.StatusOK, object{"exitCode": ran.ExitCode, "stdout": ran.Stdout})
	return nil
}
