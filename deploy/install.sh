#!/usr/bin/env bash
# Path: deploy/install.sh
# Used by: deploy/deploy.sh, which runs it as root on the server from the release it has just unpacked.
# Purpose: Makes that release the running one: its Bun, its dependencies, the systemd units, the restart and a check that it answers.
set -euo pipefail
umask 022

release=$(cd "$(dirname "$0")/.." && pwd)
root=/opt/cloud-swe
port=8787

# The Bun version the release was tested with, checked against the hash Bun publishes.
version=$(cat "$release/.bun-version")
bun=$root/bun/$version

if [[ ! -x $bun/bun ]]; then
  download=$(mktemp -d)
  trap 'rm -rf "$download"' EXIT
  arch=$(uname -m)
  zip=bun-linux-${arch/x86_64/x64}
  from=https://github.com/oven-sh/bun/releases/download/bun-v$version
  curl -fsSL --output-dir "$download" -O "$from/$zip.zip" -O "$from/SHASUMS256.txt"
  (cd "$download" && sha256sum --check --ignore-missing --status SHASUMS256.txt)
  python3 -m zipfile -e "$download/$zip.zip" "$download"
  install -D -m 755 "$download/$zip/bun" "$bun/bun"
fi

ln -sfn "$bun/bun" "$release/bun"
(cd "$release" && ./bun install --frozen-lockfile --production --ignore-scripts </dev/null)

id cloud-swe >/dev/null 2>&1 ||
  useradd --system --home-dir /var/lib/cloud-swe --no-create-home --shell /usr/sbin/nologin cloud-swe

install -m 644 "$release"/deploy/cloud-swe{.service,-backup.service,-backup.timer} /etc/systemd/system/
systemctl daemon-reload

if [[ ! -f /etc/cloud-swe.env ]]; then
  echo "Unpacked, not started: /etc/cloud-swe.env is missing. See deploy/README.md."
  exit 0
fi

ln -sfn "$release" "$root/current"
systemctl enable --quiet cloud-swe cloud-swe-backup.timer
systemctl restart cloud-swe
systemctl start cloud-swe-backup.timer

# Its output stays: on a tailnet without HTTPS it waits, and says where to turn that on.
# Tailnet only. Funnel, which would make it public, can't use this port: it serves 443, 8443 and 10000 alone.
tailscale serve --bg --https=$port "http://127.0.0.1:$port"

# A 401 is the server's own answer to a request without a token.
for _ in $(seq 30); do
  if [[ $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/v1/account") == 401 ]]; then
    # The three newest releases stay.
    ls -1dt "$root"/releases/* | tail -n +4 | xargs -r rm -rf
    echo "Running $(basename "$release") on Bun $version."
    exit 0
  fi

  sleep 1
done

journalctl -u cloud-swe -n 30 --no-pager
echo "$(basename "$release") does not answer. The release before it: deploy/deploy.sh <ssh host> <commit>." >&2
exit 1
