package main

import (
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// The oldest build of each of Ubuntu 24.04's kernels that may run a sandbox. What keeps a VM in is the kernel too, so
// raise these when Ubuntu fixes something there. Its other kernels number their builds differently.
var oldestKernels = map[string][2]int{"6.8.0": {149, 149}, "7.0.0": {43, 43}}

var ubuntuKernel = regexp.MustCompile(`^Ubuntu (\d+\.\d+\.\d+)-(\d+)\.(\d+)\S*-generic `)

// checkKernel says what is wrong with a kernel. It takes what /proc/version_signature holds.
func checkKernel(signature string) error {
	signature = strings.TrimSpace(signature)
	found := ubuntuKernel.FindStringSubmatch(signature + " ")
	if found == nil || oldestKernels[found[1]] == [2]int{} {
		return fmt.Errorf("sandboxes don't run on this kernel (%s): use linux-generic or linux-generic-hwe-24.04", signature)
	}
	oldest := oldestKernels[found[1]]
	abi, _ := strconv.Atoi(found[2])
	build, _ := strconv.Atoi(found[3])
	if abi < oldest[0] || abi == oldest[0] && build < oldest[1] {
		return fmt.Errorf("this kernel (%s) lacks fixes: update to %s-%d.%d or later and restart the server", signature, found[1], oldest[0], oldest[1])
	}
	return nil
}

// checkKernel checks the kernel this server runs.
func (c config) checkKernel() error {
	if c.anyKernel {
		return nil
	}
	signature, err := os.ReadFile("/proc/version_signature")
	if err != nil {
		return err
	}
	return checkKernel(string(signature))
}
