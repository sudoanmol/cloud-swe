package main

import (
	"fmt"
	"net/netip"
	"path/filepath"
)

// A place is what one slot number gives a sandbox, for as long as it exists: a memory image holds these paths and
// addresses, so they can never change under it.
type place struct {
	// The account its VM process runs as. No other process has it.
	uid int
	dir string
	// The network device on the host, the host's address on it and the VM's, both in one /30.
	tap        string
	host, addr netip.Addr
	mac        string
}

func (c config) place(slot int) place {
	uid := 200_000 + slot
	base := uint32(10)<<24 | uint32(200)<<16 | uint32(slot)*4
	at := func(n uint32) netip.Addr {
		ip := base + n
		return netip.AddrFrom4([4]byte{byte(ip >> 24), byte(ip >> 16), byte(ip >> 8), byte(ip)})
	}
	return place{
		uid:  uid,
		dir:  filepath.Join(c.data, "sandboxes", fmt.Sprint(uid)),
		tap:  fmt.Sprintf("cs%d", slot),
		host: at(1),
		addr: at(2),
		mac:  fmt.Sprintf("02:00:00:00:%02x:%02x", slot>>8, slot&0xff),
	}
}

const imagePrefix = "image-"

var sandboxes = netip.MustParsePrefix("10.200.0.0/16")

// slotOf is the slot whose VM has the address. Slot 0 is never used, so it stands for every other address.
func slotOf(addr netip.Addr) int {
	if !sandboxes.Contains(addr) {
		return 0
	}
	b := addr.As4()
	return (int(b[2])<<8 | int(b[3])) / 4
}

func (p place) disk() string   { return filepath.Join(p.dir, "disk.ext4") }
func (p place) kernel() string { return filepath.Join(p.dir, "vmlinuz") }
func (p place) api() string    { return filepath.Join(p.dir, "api.sock") }
func (p place) vsock() string  { return filepath.Join(p.dir, "vsock.sock") }
func (p place) serial() string { return filepath.Join(p.dir, "serial.sock") }
func (p place) image(number int) string {
	return filepath.Join(p.dir, fmt.Sprint(imagePrefix, number))
}
func (p place) unit() string { return fmt.Sprintf("cswe-vm@%d.service", p.uid) }
