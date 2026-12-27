package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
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

// systemctl starts or stops the sandbox's VM, whatever other units do. systemd would otherwise keep both waiting while
// cswe-host is told to end, which waits for them: the units have an order, for a shutdown (../deploy/cswe-vm@.service).
func (p place) systemctl(ctx context.Context, verb string) error {
	_, err := command(ctx, "systemctl", verb, "--job-mode=ignore-dependencies", p.unit())
	return err
}

func (p place) startUnit(ctx context.Context) error { return p.systemctl(ctx, "start") }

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
	if err := p.systemctl(ctx, "stop"); err != nil {
		return err
	}
	if ended, err := p.unitEnded(ctx); err != nil || !ended {
		return errors.Join(fmt.Errorf("%s is still there", p.unit()), err)
	}
	return nil
}

// makeTap gives the sandbox its network device. The VM's process may open it without any right over the network.
func (p place) makeTap(ctx context.Context) error {
	if !exists("/sys/class/net/" + p.tap) {
		if _, err := command(ctx, "ip", "tuntap", "add", "dev", p.tap, "mode", "tap", "user", fmt.Sprint(p.uid), "vnet_hdr"); err != nil {
			return err
		}
	}
	// Also for one that is there: an earlier start may have been cut short here.
	if _, err := command(ctx, "ip", "address", "replace", p.host.String()+"/30", "dev", p.tap); err != nil {
		return err
	}
	if err := os.WriteFile("/proc/sys/net/ipv6/conf/"+p.tap+"/disable_ipv6", []byte("1"), 0); err != nil && !errors.Is(err, fs.ErrNotExist) {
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
// It isn't flushed. A file that an earlier try left is replaced.
func clone(from, to string, uid int) error {
	// It may be the folder of a VM, whose process could have put a link there.
	source, err := os.OpenFile(from, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer source.Close()
	target, err := create(to)
	if err != nil {
		return err
	}
	defer target.Close()
	if err := unix.IoctlFileClone(int(target.Fd()), int(source.Fd())); err != nil {
		return fmt.Errorf("clone %s: %w", from, err)
	}
	return target.Chown(uid, uid)
}

// create makes a new, empty file in place of what has the name. It never opens what is there, which may be a link.
func create(path string) (*os.File, error) {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
}

// dial connects to a socket of the VM's process. A link in its folder could lead to another sandbox's or to one of this
// server's, so whoever answers must run as this sandbox's user.
func (p place) dial(ctx context.Context, socket string) (net.Conn, error) {
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "unix", socket)
	if err != nil {
		return nil, err
	}
	raw, err := conn.(*net.UnixConn).SyscallConn()
	var peer *unix.Ucred
	if err == nil {
		var failure error
		err = raw.Control(func(fd uintptr) { peer, failure = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED) })
		err = errors.Join(err, failure)
	}
	if err == nil && int(peer.Uid) != p.uid {
		err = errors.New("the socket isn't this sandbox's")
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}

// open opens a file or folder of the sandbox to read it. The VM's process may have put links there, or do it now: none is
// followed out of the sandbox's folder.
func (p place) open(path string) (*os.File, error) {
	folder, err := os.OpenRoot(p.dir)
	if err != nil {
		return nil, err
	}
	defer folder.Close()
	path, err = filepath.Rel(p.dir, path)
	if err != nil {
		return nil, err
	}
	return folder.OpenFile(path, os.O_RDONLY|unix.O_NONBLOCK, 0)
}

// flush puts a file or folder of the sandbox on the disk.
func (p place) flush(path string) error {
	file, err := p.open(path)
	if err != nil {
		return err
	}
	return errors.Join(file.Sync(), file.Close())
}

// flushImage puts everything in a memory image on the disk.
func (p place) flushImage(number int) error {
	image, err := p.open(p.image(number))
	if err != nil {
		return err
	}
	files, err := image.ReadDir(-1)
	for _, file := range files {
		err = errors.Join(err, p.flush(filepath.Join(p.image(number), file.Name())))
	}
	return errors.Join(err, image.Sync(), image.Close())
}

// prefetch asks for the memory in an image to be read into this server's memory that nobody else needs, so the next wake
// finds it there.
func (p place) prefetch(number int) {
	file, err := p.open(filepath.Join(p.image(number), "memory-ranges"))
	if err != nil {
		return
	}
	defer file.Close()
	_ = unix.Fadvise(int(file.Fd()), 0, 0, unix.FADV_WILLNEED)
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

// availableMemory is what a new program could have, in bytes, without swap. The kernel's own number isn't enough: while the
// sandboxes, at their limit, wait for memory, that number stays high. What lies in swap from before is no reason to wait.
func availableMemory() (int64, error) {
	content, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, err
	}
	var total, available int64
	for line := range strings.Lines(string(content)) {
		_, _ = fmt.Sscanf(line, "MemTotal: %d kB", &total)
		_, _ = fmt.Sscanf(line, "MemAvailable: %d kB", &available)
	}
	if available == 0 {
		return 0, errors.New("no MemAvailable")
	}
	available <<= 10
	if waitedForMemory() >= 15 {
		available = max(0, min(available, total<<10-uses(memoryStat(cgroups))))
	}
	return available, nil
}
