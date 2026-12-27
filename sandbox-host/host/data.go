package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// What the opened disk is called under /dev/mapper.
const mapped = "cswe"

// As the install script mounts it. uquota counts what each VM's user has on it.
const mountOptions = "noatime,uquota"

// mounted is whether the data folder is a file system of its own.
func (c config) mounted() bool {
	return exec.Command("mountpoint", "--quiet", c.data).Run() == nil
}

// unlock opens the encrypted disk and mounts it. The key goes to cryptsetup on standard input, so no other process sees
// it. It never formats anything.
func (c config) unlock(ctx context.Context, key []byte) error {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	if _, err := os.Stat("/dev/mapper/" + mapped); errors.Is(err, os.ErrNotExist) {
		open := exec.CommandContext(ctx, "cryptsetup", "open", "--type", "luks2", "--key-file", "-", "--allow-discards", c.device, mapped)
		open.Stdin = bytes.NewReader(key)
		if err := open.Run(); err != nil {
			var exit *exec.ExitError
			// 2 is cryptsetup's "no permission (bad passphrase)".
			if errors.As(err, &exit) && exit.ExitCode() == 2 {
				return errWrongKey
			}
			return errors.Join(errFailed, err)
		}
	}
	// An earlier try may have got this far, or further.
	if !c.mounted() {
		// Without discard: many a disk takes so long to erase a deleted memory image that every write waits for it. A timer
		// has it done.
		if _, err := command(ctx, "mount", "-o", mountOptions, "/dev/mapper/"+mapped, c.data); err != nil {
			return err
		}
	}
	// The host's swap, on this disk because it can hold a VM's memory. The install script makes it.
	swap := filepath.Join(c.data, "swap")
	inUse, err := os.ReadFile("/proc/swaps")
	if err != nil {
		return err
	}
	if exists(swap) && !strings.Contains(string(inUse), swap+" ") {
		if _, err := command(ctx, "swapon", swap); err != nil {
			return err
		}
	}
	return nil
}

// The largest disk of a sandbox (../image/build.sh).
const diskMB = 40 << 10

// limitDisk keeps each VM's process from filling the data disk, or a folder with files without end. While one goes to
// sleep it has two memory images, and a dozen files.
func (c config) limitDisk() error {
	if c.device == "" {
		return nil
	}
	limit := fmt.Sprintf("limit -d bhard=%dm ihard=1000", diskMB+3*c.memoryMB)
	_, err := command(context.Background(), "xfs_quota", "-x", "-c", limit, c.data)
	return err
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
