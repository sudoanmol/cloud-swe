package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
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
	err = json.Unmarshal(content, &info)
	return info.State, err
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
			return new(net.Dialer).DialContext(ctx, "unix", p.api())
		},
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
		return nil, fmt.Errorf("%s: %d: %s", call, response.StatusCode, reason)
	}
	return io.ReadAll(response.Body)
}

// waitForVMM returns once the process that was just started takes calls.
func (p place) waitForVMM(ctx context.Context) error {
	for {
		conn, err := net.Dial("unix", p.api())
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
// used: without that it writes all 8 GB. From its first wake on the memory is private (wakePrivate). Never add huge pages,
// KSM or resizable memory: each would make every sleep write everything.
func (c config) vmConfig(p place, id string) object {
	return object{
		"payload": object{
			"kernel": p.kernel(),
			// The image reads its address from here (cswe-network), and whether it is a copy (cswe-copy).
			"cmdline": fmt.Sprintf("root=/dev/vda rw console=ttyS0 quiet net.ifnames=0 systemd.mask=serial-getty@ttyS0.service"+
				" cswe.ip=%s/30 cswe.gw=%s cswe.id=%s", p.addr, p.host, id),
		},
		"cpus":    object{"boot_vcpus": c.cpus, "max_vcpus": c.cpus},
		"memory":  object{"size": c.memoryMB << 20, "shared": true},
		"disks":   []object{{"path": p.disk(), "image_type": "Raw"}},
		"net":     []object{{"tap": p.tap, "mac": p.mac}},
		"vsock":   object{"cid": 3, "socket": p.vsock()},
		"balloon": object{"size": 0, "free_page_reporting": true},
		"serial":  object{"mode": "Socket", "socket": p.serial()},
		"console": object{"mode": "Off"},
		// The process may open its own folder and nothing else. The folder is named because sleep writes images there.
		"landlock_enable": true,
		"landlock_rules":  []object{{"path": p.dir, "access": "rw"}},
	}
}
