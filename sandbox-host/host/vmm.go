package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// vmm sends one call to the Cloud Hypervisor process of a sandbox.
func (p place) vmm(ctx context.Context, call string, body any) error {
	_, err := p.askVMM(ctx, http.MethodPut, call, body)
	return err
}

// vmState is what the process says about its VM: Created, Running, Paused or Shutdown. Without a VM it is an error.
func (p place) vmState(ctx context.Context) (string, error) {
	var info struct {
		State string `json:"state"`
	}
	content, err := p.askVMM(ctx, http.MethodGet, "vm.info", nil)
	if err != nil {
		return "", err
	}
	if json.Unmarshal(content, &info) != nil {
		return "", errors.New("vm.info: the answer can't be read")
	}
	return info.State, nil
}

func (p place) askVMM(ctx context.Context, method, call string, body any) ([]byte, error) {
	var content bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&content).Encode(body); err != nil {
			return nil, err
		}
	}
	client := http.Client{Transport: &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return p.dial(ctx, p.api())
		},
		MaxResponseHeaderBytes: maxHeaders,
	}}
	request, err := http.NewRequestWithContext(ctx, method, "http://vmm/api/v1/"+call, &content)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 {
		reason, _ := io.ReadAll(io.LimitReader(response.Body, 2048))
		return nil, fmt.Errorf("%s: %d: %q", call, response.StatusCode, reason)
	}
	return io.ReadAll(io.LimitReader(response.Body, 1<<20))
}

// waitForVMM returns once the process that was just started takes calls.
func (p place) waitForVMM(ctx context.Context) error {
	for {
		conn, err := p.dial(ctx, p.api())
		if err == nil {
			return conn.Close()
		}
		if ended, _ := p.unitEnded(ctx); ended {
			return fmt.Errorf("%s ended at once", p.unit())
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("%s doesn't answer: %w", p.unit(), ctx.Err())
		case <-time.After(5 * time.Millisecond):
		}
	}
}

type object = map[string]any

// vmConfig describes a VM that boots. Its memory is shared because only then does its first sleep skip the pages it never
// used: without that it writes all 8 GB. From its first wake on the memory is private (toWake). Never add huge pages, KSM or
// resizable memory: each would make every sleep write everything.
func (c config) vmConfig(p place, id string) object {
	return object{
		"payload": object{
			"kernel": p.kernel(),
			// The image reads its address from here (cswe-network), and whether it is a copy (cswe-copy).
			"cmdline": fmt.Sprintf("root=/dev/vda rw console=ttyS0 quiet net.ifnames=0 systemd.mask=serial-getty@ttyS0.service"+
				" cswe.ip=%s/30 cswe.gw=%s cswe.id=%s", p.addr, p.host, id),
		},
		"cpus":   object{"boot_vcpus": c.cpus, "max_vcpus": c.cpus},
		"memory": object{"size": c.memoryMB << 20, "shared": true},
		// The devices have names because a memory image refers to them, and toWake describes them again.
		"disks": []object{{"id": "disk", "path": p.disk(), "image_type": "Raw"}},
		// The VM finishes its own packets. This server's kernel is never asked to do it.
		"net":     []object{{"id": "net", "tap": p.tap, "mac": p.mac, "offload_csum": false, "offload_tso": false, "offload_ufo": false}},
		"vsock":   object{"id": "vsock", "cid": 3, "socket": p.vsock()},
		"balloon": object{"size": 0, "free_page_reporting": true},
		"serial":  object{"mode": "Socket", "socket": p.serial()},
		"console": object{"mode": "Off"},
		// The process may open its own folder and nothing else. The folder is named because sleep writes images there.
		"landlock_enable": true,
		"landlock_rules":  []object{{"path": p.dir, "access": "rw"}},
	}
}

// toWake is the same VM as it continues from an image: with private memory, because only that can be read from the image
// bit by bit, and be saved again by writing what changed.
func toWake(vm string) ([]byte, error) {
	var described object
	if err := json.Unmarshal([]byte(vm), &described); err != nil {
		return nil, err
	}
	memory, ok := described["memory"].(object)
	if !ok {
		return nil, errors.New("the VM isn't described")
	}
	memory["shared"] = false
	return json.Marshal(described)
}

// describe writes what an image is started as. The VM's process left a description there too, which could ask for anything,
// so it is never read. The caller has ended that process.
func (p place) describe(image int, vm []byte) error {
	folder, err := os.OpenRoot(p.dir)
	if err != nil {
		return err
	}
	defer folder.Close()
	path := filepath.Join(filepath.Base(p.image(image)), "config.json")
	if err := folder.Remove(path); err != nil {
		return err
	}
	file, err := folder.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = file.Write(vm)
	return errors.Join(err, file.Chown(p.uid, p.uid), file.Close())
}
