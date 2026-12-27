//go:build crashpoints

package main

import (
	"log/slog"
	"os"
	"strings"
	"syscall"
)

// at ends this process the way a crash would when the file names this step. The file goes first, so it happens once.
func at(step string) {
	const file = "/run/cswe-crash"
	if want, err := os.ReadFile(file); err != nil || strings.TrimSpace(string(want)) != step {
		return
	}
	_ = os.Remove(file)
	slog.Warn("crash", "at", step)
	_ = syscall.Kill(os.Getpid(), syscall.SIGKILL)
	select {}
}
