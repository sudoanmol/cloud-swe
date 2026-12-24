//go:build !crashpoints

package main

// at names a step of a sleep, a wake or a recovery. Only a build with the tag crashpoints does anything there.
func at(string) {}
