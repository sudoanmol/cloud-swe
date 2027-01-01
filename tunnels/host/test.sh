#!/bin/bash
# Runs the host's tests in Linux, where a deployed server is, and checks that it builds for a Mac too.
set -euo pipefail
cd "$(dirname "$0")"
# Some tests need 20 GB free, which Docker's own disk may not have. This takes only the memory that they use. One fills
# /dev/shm.
docker run --rm --tmpfs /tmp:exec,size=64g --shm-size 64m -v "$PWD:/src" -v cloud-swe-tunnels-go:/go -w /src golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e \
  sh -c 'test -z "$(gofmt -l .)" && go vet ./... && GOOS=darwin go vet ./... && go test -race ./...'
