package main

import "net/http"

// An apiError is an answer the app server knows how to read. Its code never carries a detail of the request.
type apiError struct {
	status int
	code   string
}

func (e apiError) Error() string { return e.code }

var (
	errInvalid     = apiError{http.StatusBadRequest, "invalid"}
	errNotFound    = apiError{http.StatusNotFound, "not_found"}
	errGone        = apiError{http.StatusNotFound, "gone"}
	errPaused      = apiError{http.StatusConflict, "paused"}
	errDeleted     = apiError{http.StatusGone, "deleted"}
	errTooLarge    = apiError{http.StatusRequestEntityTooLarge, "too_large"}
	errLocked      = apiError{http.StatusLocked, "locked"}
	errWrongKey    = apiError{http.StatusForbidden, "wrong_key"}
	errNoMemory    = apiError{http.StatusServiceUnavailable, "no_memory"}
	errNoDisk      = apiError{http.StatusInsufficientStorage, "no_disk"}
	errNoSpace     = apiError{http.StatusInsufficientStorage, "no_space"}
	errBusy        = apiError{http.StatusConflict, "busy"}
	errUnreachable = apiError{http.StatusBadGateway, "unreachable"}
	errFailed      = apiError{http.StatusInternalServerError, "failed"}
)
