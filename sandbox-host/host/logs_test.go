package main

import (
	"encoding/json"
	"io"
	"strings"
	"testing"
)

// What runs in a sandbox decides what its kernel and its helper say.
func TestWhatIsSaidOfASandboxsMemoryIsShort(t *testing.T) {
	log := logInto(t)
	b := (&host{boxes: map[string]*box{}}).box(first)
	kill := "Killed process 1 (" + strings.Repeat("a", 2000) + ") total-vm:1kB, anon-rss:2048kB\n"
	_, _ = io.Copy(b.console, strings.NewReader(strings.Repeat(kill, 1000)))
	if lines := strings.Count(log.String(), "\n"); lines < 50 || lines > 150 {
		t.Errorf("1000 kills left %d lines", lines)
	}
	if len(log.String()) > 100<<10 {
		t.Errorf("they left %d bytes", len(log.String()))
	}

	one := `{"name":"` + strings.Repeat("a", 1<<20) + `","bytes":"1"},`
	var a guestAnswer
	must(t, json.Unmarshal([]byte(`{"largest":[`+strings.Repeat(one, 9)+`{"name":"b","bytes":"1"}]}`), &a))
	if said := a.biggest(); len(said) > 200 {
		t.Errorf("the largest programs take %d bytes", len(said))
	}
}
