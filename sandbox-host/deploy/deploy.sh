#!/usr/bin/env bash
# Builds the checkout and runs it on the sandbox server, over SSH. Running sandboxes go on.
# The first time, name the empty disk for the sandboxes and pipe in its key:
#   bun server/scripts/sandbox-disk-key.ts | sandbox-host/deploy/deploy.sh <ssh host> /dev/<disk>
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

host=${1:?usage: sandbox-host/deploy/deploy.sh <ssh host> [empty disk]}
device=${2:-}
release=$(git describe --always --abbrev=12 --exclude '*' --dirty)
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT

mkdir "$staging/bin"
cp "$(sandbox-host/guest/build.sh)" sandbox-host/guest/cswe-exec.service "$staging/bin/"
(cd sandbox-host/host && CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "-s -w -X main.version=$release" -o "$staging/bin/cswe-host" .)
cp -R sandbox-host/deploy sandbox-host/image "$staging/"
cp server/scripts/e2b-template/runc "$staging/image/files/runc"

to=/opt/cswe/releases/$release
# Unpacked beside an earlier copy and swapped in, because the server may be running from it.
COPYFILE_DISABLE=1 tar --no-xattrs -czf - -C "$staging" . |
  ssh "$host" "sudo bash -c 'set -euo pipefail; rm -rf $to.new; mkdir -p $to.new; tar -xzf - --no-same-owner -C $to.new; rm -rf $to; mv $to.new $to'"

if [[ -n $device ]]; then
  ssh "$host" "sudo $to/deploy/install.sh $device"
else
  ssh -n "$host" "sudo $to/deploy/install.sh"
fi
