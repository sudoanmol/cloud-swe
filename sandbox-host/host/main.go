// cswe-host runs one virtual machine per sandbox on this server, and answers the app server's calls about them. With
// -tunnels it runs beside the app server instead, and reaches sandboxes that are on somebody else's machines.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

// Set at build time to the commit it was built from.
var version = "dev"

type config struct {
	// Where images, sandboxes and the database are: the mounted data disk.
	data string
	// The encrypted disk mounted there, or empty when the folder is used as it is (tests on GitHub's runners).
	device string
	// Each sandbox's memory at most.
	memoryMB int64
	cpus     int
	// What a sandbox that starts is expected to use, in the first minutes at least.
	countMB int64
	// Whether sandboxes run on a kernel that isn't known to be safe (tests on GitHub's runners).
	anyKernel bool
}

func main() {
	slog.SetDefault(newLogger())
	var c config
	listen := flag.String("listen", "127.0.0.1:7070", "address of the API: loopback, with tailscale serve in front")
	tokenFile := flag.String("token-file", "/etc/cswe/token", "file with the API's bearer token")
	flag.StringVar(&c.data, "data", "/srv/cswe", "folder of images, sandboxes and the database")
	flag.StringVar(&c.device, "device", "", "encrypted disk to unlock and mount at -data")
	flag.Int64Var(&c.memoryMB, "memory-mb", 8192, "memory of a sandbox")
	flag.IntVar(&c.cpus, "cpus", 4, "CPU threads of a sandbox")
	flag.Int64Var(&c.countMB, "count-mb", 3072, "memory to count for a sandbox that starts")
	flag.BoolVar(&c.anyKernel, "any-kernel", false, "run sandboxes on any kernel, for tests")
	onlyCheck := flag.Bool("check-kernel", false, "only say whether sandboxes may run on this kernel")
	socket := flag.String("tunnels", "", "Unix socket to answer on as the end of the tunnels to other machines, with their keys in -data")
	flag.Parse()

	if *onlyCheck {
		if err := c.checkKernel(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	work := func() error { return run(c, *listen, *tokenFile) }
	if *socket != "" {
		work = func() error { return runTunnels(c.data, *socket) }
	}
	if err := work(); err != nil {
		slog.Error("stopped", "error", err)
		os.Exit(1)
	}
}

func run(c config, listen, tokenFile string) error {
	// The disk key passes through this process, so it must never be written to disk in a crash.
	if err := syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{}); err != nil {
		return err
	}

	token, err := os.ReadFile(tokenFile)
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(token))) < 32 {
		return errors.New("the API token is missing or too short")
	}

	s := newServer(c, strings.TrimSpace(string(token)))
	if err := s.openIfMounted(); err != nil {
		return err
	}

	web := &http.Server{Addr: listen, Handler: s, ReadHeaderTimeout: 10 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		<-ctx.Done()
		end, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = web.Shutdown(end)
		_ = web.Close()
	}()
	slog.Info("listening", "address", listen, "version", version)
	if err := web.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	// Until the calls have ended too, a sandbox with one can't sleep.
	<-ended
	if h := s.host.Load(); h != nil {
		h.close()
		// Sandboxes run in units of their own and go on without us, unless the whole server ends.
		if shuttingDown() {
			h.sleepAll()
		}
	}
	return nil
}

func shuttingDown() bool {
	state, _ := exec.Command("systemctl", "is-system-running").Output()
	return strings.TrimSpace(string(state)) == "stopping"
}
