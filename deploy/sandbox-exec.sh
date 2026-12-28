#!/usr/bin/env bash
# Downloads the pinned sandbox-exec binary from sudoanmol/sandbox-host and verifies its SHA-256 checksum.
# Usage: deploy/sandbox-exec.sh <amd64|arm64> <output path>
set -euo pipefail

VERSION=v0.1.0
REPO=sudoanmol/sandbox-host
SHA256_AMD64=798fe0e62fb4ada06f5abcb199789715ff57ea2534fbd3e3ca11c2e9b7060d66
SHA256_ARM64=84d80ced81d7717a6db9334bbfd3e2ccb2046105ed61f5a1e1aa5bcb38172a3c

arch=${1:?usage: deploy/sandbox-exec.sh <amd64|arm64> <output path>}
out=${2:?usage: deploy/sandbox-exec.sh <amd64|arm64> <output path>}

case "$arch" in
  amd64|x86_64) arch=amd64; want=$SHA256_AMD64 ;;
  arm64|aarch64) arch=arm64; want=$SHA256_ARM64 ;;
  *) echo "unsupported arch: $arch" >&2; exit 1 ;;
esac

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
curl -fsSL -o "$tmp" "https://github.com/$REPO/releases/download/$VERSION/sandbox-exec-linux-$arch"
got=$( (sha256sum "$tmp" 2>/dev/null || shasum -a 256 "$tmp") | awk '{print $1}' )
if [[ $got != "$want" ]]; then
  echo "checksum mismatch for sandbox-exec-linux-$arch ($VERSION): got $got, want $want" >&2
  exit 1
fi
mkdir -p "$(dirname "$out")"
install -m 755 "$tmp" "$out"
