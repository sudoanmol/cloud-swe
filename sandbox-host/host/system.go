package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// command runs a system tool and returns what it printed. Its arguments must hold no secret: an error repeats them.
func command(ctx context.Context, name string, args ...string) (string, error) {
	if _, limited := ctx.Deadline(); !limited {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
	}
	cmd := exec.CommandContext(ctx, name, args...)
	var out, problem bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &problem
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(problem.String()))
	}
	return strings.TrimSpace(out.String()), nil
}

func (p place) startUnit(ctx context.Context) error {
	_, err := command(ctx, "systemctl", "start", p.unit())
	return err
}

// unitEnded is whether no process of the sandbox's VM is left.
func (p place) unitEnded(ctx context.Context) (bool, error) {
	state, err := command(ctx, "systemctl", "show", "--property=ActiveState", "--value", p.unit())
	return state == "inactive" || state == "failed", err
}

// stopUnit ends the VM's process at once, and returns only when it is proven gone: its disk may then be used again. A
// killed process goes only when the disk has taken what it was writing, and a busy disk can need most of a minute.
func (p place) stopUnit(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	if _, err := command(ctx, "systemctl", "stop", p.unit()); err != nil {
		return err
	}
	if ended, err := p.unitEnded(ctx); err != nil || !ended {
		return errors.Join(fmt.Errorf("%s is still there", p.unit()), err)
	}
	return nil
}

// makeTap gives the sandbox its network device. The VM's process may open it without any right over the network.
func (p place) makeTap(ctx context.Context) error {
	if _, err := os.Stat("/sys/class/net/" + p.tap); err == nil {
		return nil
	}
	if _, err := command(ctx, "ip", "tuntap", "add", "dev", p.tap, "mode", "tap", "user", fmt.Sprint(p.uid), "vnet_hdr"); err != nil {
		return err
	}
	if err := os.WriteFile("/proc/sys/net/ipv6/conf/"+p.tap+"/disable_ipv6", []byte("1"), 0); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if _, err := command(ctx, "ip", "address", "add", p.host.String()+"/30", "dev", p.tap); err != nil {
		return err
	}
	_, err := command(ctx, "ip", "link", "set", p.tap, "up")
	return err
}

func (p place) removeTap(ctx context.Context) error {
	if _, err := os.Stat("/sys/class/net/" + p.tap); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	_, err := command(ctx, "ip", "link", "delete", p.tap)
	return err
}

// checkFirewall refuses to go on without the rules that keep a VM away from everything but the internet.
func checkFirewall(ctx context.Context) error {
	_, err := command(ctx, "nft", "list", "chain", "inet", "cswe", "forward")
	return err
}

// clone makes a copy that shares its blocks with the original until either changes, so it takes no time or space.
// It isn't flushed.
func clone(from, to string, uid int) error {
	// It may be the folder of a VM, whose process could have put a link there.
	source, err := os.OpenFile(from, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer source.Close()
	target, err := os.OpenFile(to, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer target.Close()
	if err := unix.IoctlFileClone(int(target.Fd()), int(source.Fd())); err != nil {
		return fmt.Errorf("clone %s: %w", from, err)
	}
	return target.Chown(uid, uid)
}

// remove deletes a file or folder that no VM uses. The disk frees a deleted file later, so the files are emptied first:
// whoever then asks how much is free hears the truth, and doesn't delete more. A VM's process may swap what is in its folder
// for links meanwhile, so nothing here is reached by a path that could lead out of the folder.
func remove(path string) error {
	folder, err := os.OpenRoot(filepath.Dir(path))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer folder.Close()
	name := filepath.Base(path)
	err = fs.WalkDir(folder.FS(), name, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return err
		}
		file, err := folder.OpenFile(path, os.O_WRONLY|os.O_TRUNC|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		return file.Close()
	})
	if errors.Is(err, fs.ErrNotExist) {
		err = nil
	}
	return errors.Join(err, folder.RemoveAll(name))
}

type space struct{ free, total int64 }

func diskSpace(path string) (space, error) {
	var s unix.Statfs_t
	err := unix.Statfs(path, &s)
	return space{int64(s.Bavail) * int64(s.Bsize), int64(s.Blocks) * int64(s.Bsize)}, err
}

// availableMemory is what the kernel could give to a new program, in bytes.
func availableMemory() (int64, error) {
	content, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, err
	}
	for line := range strings.Lines(string(content)) {
		var kb int64
		if n, _ := fmt.Sscanf(line, "MemAvailable: %d kB", &kb); n == 1 {
			return kb * 1024, nil
		}
	}
	return 0, errors.New("no MemAvailable")
}
