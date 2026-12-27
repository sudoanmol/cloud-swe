package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

const (
	maxFileBytes = 64 << 20
	maxBodyBytes = 1 << 20
	// The longest a short command may run.
	maxExec = 10 * time.Minute
	// The longest output of one, in characters.
	maxStdout = 4 << 20
)

type server struct {
	config config
	token  [sha256.Size]byte
	routes *http.ServeMux
	// Nil until the data disk is unlocked.
	host      atomic.Pointer[host]
	unlocking sync.Mutex
}

func newServer(c config, token string) *server {
	s := &server{config: c, token: sha256.Sum256([]byte(token)), routes: http.NewServeMux()}
	s.handle("GET /v1/health", s.health)
	s.handle("POST /v1/unlock", s.unlock)

	s.opened("GET /v1/sandboxes", s.list)
	s.opened("PUT /v1/sandboxes/{id}", s.create)
	s.opened("GET /v1/sandboxes/{id}", s.inspect)
	s.opened("DELETE /v1/sandboxes/{id}", s.delete)
	s.opened("POST /v1/sandboxes/{id}/resume", s.resume)
	s.opened("POST /v1/sandboxes/{id}/renew", s.renew)
	s.opened("POST /v1/sandboxes/{id}/pause", s.pause)
	s.opened("PUT /v1/sandboxes/{id}/headers", s.setHeaders)
	s.opened("POST /v1/sandboxes/{id}/copies", s.copy)

	for pattern, run := range guestRoutes {
		s.opened(pattern, func(h *host, w http.ResponseWriter, r *http.Request) error { return run(h.guest, w, r) })
	}
	return s
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	given := sha256.Sum256([]byte(token))
	if subtle.ConstantTimeCompare(given[:], s.token[:]) != 1 {
		answer(w, http.StatusUnauthorized, object{"error": "unauthorized"})
		return
	}
	// Past the router, which would redirect a path that holds `//` or `..`.
	if to := portRoute.FindStringSubmatch(r.URL.EscapedPath()); to != nil {
		s.ports(w, r, to[1], to[2], to[3])
		return
	}
	s.routes.ServeHTTP(w, r)
}

// A finder is how a call reaches the helper in its sandbox. The sandbox stays as it is until done has run.
type finder func(id string) (g guest, done func(), err error)

// guestRoutes are the calls that the helper answers, whatever the sandbox runs on.
var guestRoutes = map[string]func(find finder, w http.ResponseWriter, r *http.Request) error{
	"GET /v1/sandboxes/{id}/file":       readFile,
	"PUT /v1/sandboxes/{id}/file":       writeFile,
	"GET /v1/sandboxes/{id}/info":       fileInfo,
	"POST /v1/sandboxes/{id}/directory": makeDirectory,
	"POST /v1/sandboxes/{id}/commands":  startCommand,
	"POST /v1/sandboxes/{id}/exec":      runCommand,
}

type handler func(w http.ResponseWriter, r *http.Request) error

func (s *server) handle(pattern string, run handler) { handle(s.routes, pattern, run) }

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

var sandboxID = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

// opened is a route that needs the data disk.
func (s *server) opened(pattern string, run func(h *host, w http.ResponseWriter, r *http.Request) error) {
	s.handle(pattern, func(w http.ResponseWriter, r *http.Request) error {
		h := s.host.Load()
		if h == nil {
			return errLocked
		}
		if strings.Contains(pattern, "{id}") {
			err := h.mayCall(r.PathValue("id"))
			if err != nil && !(r.Method == http.MethodDelete && errors.Is(err, errDeleted)) {
				return err
			}
		}
		return run(h, w, r)
	})
}

// mayCall comes before every call about a sandbox, so that none keeps anything again for one that was deleted.
func (h *host) mayCall(id string) error {
	if !sandboxID.MatchString(id) {
		return errInvalid
	}
	if _, err := h.store.get(id); errors.Is(err, errDeleted) {
		return errDeleted
	}
	return nil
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

// openIfMounted takes over a disk that is already open: after a restart of this service, or with no encrypted disk.
func (s *server) openIfMounted() error {
	if s.config.device != "" && !s.config.mounted() {
		return nil
	}
	h, err := openHost(s.config)
	if err == nil {
		s.host.Store(h)
	}
	return err
}

func (s *server) unlock(w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		Key string `json:"key"`
	}](w, r)
	if err != nil {
		return err
	}
	s.unlocking.Lock()
	defer s.unlocking.Unlock()
	if s.host.Load() == nil {
		// Half a disk is worse than none, so a caller that goes away doesn't stop this.
		if err := s.config.unlock(context.WithoutCancel(r.Context()), []byte(request.Key)); err != nil {
			return err
		}
		if err := s.openIfMounted(); err != nil {
			// What is half open keeps the database and the proxy's port. A new process begins anew, and finds the disk open.
			slog.Error("not opened", "error", err)
			os.Exit(1)
		}
		slog.Info("unlocked")
	}
	answer(w, http.StatusOK, object{"status": "ready"})
	return nil
}

func (s *server) health(w http.ResponseWriter, _ *http.Request) error {
	h := s.host.Load()
	if h == nil {
		answer(w, http.StatusOK, object{"status": "locked", "version": version})
		return nil
	}
	records, err := h.store.all()
	if err != nil {
		return err
	}
	counts, working := map[state]int{}, 0
	for _, r := range records {
		counts[r.state]++
		// One that is being started is about to work.
		if r.state == creating || r.state == starting || r.state == running && r.working(time.Now()) {
			working++
		}
	}
	memory, err := availableMemory()
	if err != nil {
		return err
	}
	disk, err := diskSpace(h.config.data)
	if err != nil {
		return err
	}
	answer(w, http.StatusOK, object{
		"status": "ready", "version": version, "sandboxes": counts, "working": working,
		"memoryAvailable": memory, "diskFree": disk.free, "diskTotal": disk.total,
	})
	return nil
}

func (s *server) list(h *host, w http.ResponseWriter, r *http.Request) error {
	installation := r.URL.Query().Get("installationId")
	if installation == "" {
		return errInvalid
	}
	records, err := h.store.all()
	if err != nil {
		return err
	}
	listed := []object{}
	for _, r := range records {
		if r.installation == installation && r.state != deleting {
			listed = append(listed, object{"sandboxId": r.id, "installationId": r.installation, "startedAt": r.createdAt.UnixMilli()})
		}
	}
	answer(w, http.StatusOK, listed)
	return nil
}

func answerState(w http.ResponseWriter, to state, err error) error {
	if err == nil {
		answer(w, http.StatusOK, object{"state": to})
	}
	return err
}

func (s *server) create(h *host, w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		InstallationID string `json:"installationId"`
		Chat           string `json:"chat"`
	}](w, r)
	if err != nil {
		return err
	}
	if request.InstallationID == "" || !sandboxID.MatchString(request.Chat) {
		return errInvalid
	}
	to, err := h.create(r.Context(), r.PathValue("id"), owner{request.InstallationID, request.Chat})
	return answerState(w, to, err)
}

func (s *server) copy(h *host, w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		ID             string `json:"id"`
		InstallationID string `json:"installationId"`
		Chat           string `json:"chat"`
	}](w, r)
	if err != nil {
		return err
	}
	if request.InstallationID == "" || !sandboxID.MatchString(request.Chat) || !sandboxID.MatchString(request.ID) || request.ID == r.PathValue("id") {
		return errInvalid
	}
	to, err := h.copy(r.Context(), r.PathValue("id"), request.ID, owner{request.InstallationID, request.Chat})
	return answerState(w, to, err)
}

func (s *server) inspect(h *host, w http.ResponseWriter, r *http.Request) error {
	to, err := h.inspect(r.PathValue("id"))
	if errors.Is(err, errDeleted) {
		return errGone
	}
	return answerState(w, to, err)
}

func (s *server) delete(h *host, w http.ResponseWriter, r *http.Request) error {
	if err := h.delete(r.Context(), r.PathValue("id")); err != nil {
		return err
	}
	answer(w, http.StatusOK, object{})
	return nil
}

// duration reads a number of seconds: at least one, and at most a year.
func duration(seconds float64) (time.Duration, error) {
	if !(seconds >= 1 && seconds <= 31_536_000) {
		return 0, errInvalid
	}
	return time.Duration(seconds * float64(time.Second)), nil
}

func (s *server) resume(h *host, w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		WorkingSeconds float64 `json:"workingSeconds"`
	}](w, r)
	if err != nil {
		return err
	}
	working, err := duration(request.WorkingSeconds)
	if err != nil {
		return err
	}
	to, err := h.resume(r.Context(), r.PathValue("id"), working)
	return answerState(w, to, err)
}

func (s *server) renew(h *host, w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		IdleSeconds float64 `json:"idleSeconds"`
	}](w, r)
	if err != nil {
		return err
	}
	idle, err := duration(request.IdleSeconds)
	if err != nil {
		return err
	}
	to, err := h.renew(r.PathValue("id"), idle)
	return answerState(w, to, err)
}

func (s *server) pause(h *host, w http.ResponseWriter, r *http.Request) error {
	return answerState(w, stopped, h.pause(r.Context(), r.PathValue("id")))
}

func (s *server) setHeaders(h *host, w http.ResponseWriter, r *http.Request) error {
	request, err := body[struct {
		Headers rules `json:"headers"`
	}](w, r)
	if err != nil {
		return err
	}
	if !request.Headers.valid() {
		return errInvalid
	}
	if err := h.setRules(r.PathValue("id"), request.Headers); err != nil {
		return err
	}
	answer(w, http.StatusOK, object{})
	return nil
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
	// Said by a program in the VM, where the agent is root.
	if file.answer.Length < 0 || file.answer.Length > limit {
		return errTooLarge
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(file.answer.Length, 10))
	// A copy that breaks off leaves the answer shorter than it said, which the caller sees as a failure.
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

// startCommand answers with one line as soon as the command has started, and with another when it ends. The second only
// says when to look: nothing here knows how it ended. Closing the connection leaves the command running.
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
	// The app server marks a sandbox as working while a command runs, so waiting for its end needs no hold on it.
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
	// The helper cuts what is longer (../guest/src/serve/commands.rs).
	if utf8.RuneCountInString(ran.Stdout) > maxStdout {
		return errTooLarge
	}
	answer(w, http.StatusOK, object{"exitCode": ran.ExitCode, "stdout": ran.Stdout})
	return nil
}
