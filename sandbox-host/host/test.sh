#!/bin/bash
# Runs the host's tests in Linux, which it is written for.
set -euo pipefail
cd "$(dirname "$0")"
docker run --rm -v "$PWD:/src" -v cswe-host-go:/go -w /src golang:1.27.5-bookworm@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e \
  sh -c 'test -z "$(gofmt -l .)" && go vet ./... && go test -race ./...'
