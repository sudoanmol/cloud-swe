package main

import "testing"

func TestKernelsThatMayRunSandboxes(t *testing.T) {
	for signature, may := range map[string]bool{
		"Ubuntu 6.8.0-149.149-generic 6.8.12\n":          true,
		"Ubuntu 6.8.0-160.160-generic 6.8.12\n":          true,
		"Ubuntu 6.8.0-148.148-generic 6.8.12\n":          false,
		"Ubuntu 7.0.0-43.43~24.04.1-generic 7.0.6\n":     true,
		"Ubuntu 7.0.0-43.42~24.04.1-generic 7.0.6\n":     false,
		"Ubuntu 6.17.0-200.200~24.04.1-generic 6.17.9\n": false,
		"Ubuntu 6.8.0-1069.74-aws 6.8.12\n":              false,
		"":                                               false,
	} {
		if err := checkKernel(signature); (err == nil) != may {
			t.Errorf("%q: %v", signature, err)
		}
	}
}
