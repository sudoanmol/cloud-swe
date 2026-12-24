package main

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"strings"
	"testing"
)

// All sandboxes share the log, and what runs in one decides what its kernel and its helper say.
func TestWhatASandboxCanLog(t *testing.T) {
	var log bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&log, nil)))
	defer slog.SetDefault(old)
	b := (&host{boxes: map[string]*box{}}).box(first)
	kill := "Killed process 1 (" + strings.Repeat("a", 2000) + ") total-vm:1kB, anon-rss:2048kB\n"
	_, _ = io.Copy(b.console, strings.NewReader(strings.Repeat(kill, 1000)))
	if lines := strings.Count(log.String(), "\n"); lines < 50 || lines > 150 {
		t.Errorf("1000 kills left %d lines", lines)
	}
	if log.Len() > 100<<10 {
		t.Errorf("they left %d bytes", log.Len())
	}

	one := `{"name":"` + strings.Repeat("a", 1<<20) + `","bytes":"1"},`
	var a guestAnswer
	must(t, json.Unmarshal([]byte(`{"largest":[`+strings.Repeat(one, 9)+`{"name":"b","bytes":"1"}]}`), &a))
	if said := a.biggest(); len(said) > 200 {
		t.Errorf("the largest programs take %d bytes", len(said))
	}
}
