#!/usr/bin/env bash
# Makes that release the running one: its Bun, its dependencies, the systemd units, the restart and a check that it
# answers.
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

# The cloud providers that the settings have a key for. With one, deploy.sh sends the programs for the tunnels.
providers=()

for provider in boat instabox; do
  ! grep -qE "^${provider^^}_API_KEY=.*[[:alnum:]]" /etc/cloud-swe.env || providers+=("$provider")
done

if [[ -x $release/bin/cloud-swe-tunnels && ${#providers[@]} -gt 0 ]]; then
  tunnels=cloud-swe-tunnels
  keys=/var/lib/$tunnels
  id $tunnels >/dev/null 2>&1 || useradd --system --home-dir $keys --no-create-home --shell /usr/sbin/nologin $tunnels
  install -d -m 700 $keys $keys/ca

  # The authority that signs for hosts with a secret header, and the key that opens the tunnels. Sandboxes trust the
  # authority: with a new one, those that exist would refuse these hosts.
  if [[ ! -e $keys/ca/key.pem ]]; then
    (umask 077 && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
      -subj '/CN=Cloud SWE sandboxes' -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
      -addext 'keyUsage=critical,keyCertSign' -keyout $keys/ca/key.new -out $keys/ca/ca.crt 2>/dev/null)
    mv $keys/ca/key.new $keys/ca/key.pem
  fi

  [[ -e $keys/ssh.key ]] || ssh-keygen -q -t ed25519 -N '' -C cloud-swe -f $keys/ssh.key
  chown -R $tunnels: $keys
  install -D -m 644 "$release/deploy/cloud-swe-backup-tunnels.conf" /etc/systemd/system/cloud-swe-backup.service.d/tunnels.conf
  systemctl daemon-reload

  replace_tunnels() {
    local unit=/etc/systemd/system/$tunnels.service

    if ! cmp -s "$release/bin/cloud-swe-tunnels" "$root/tunnels/cloud-swe-tunnels" || ! cmp -s "$release/deploy/$tunnels.service" $unit; then
      install -D -m 755 "$release/bin/cloud-swe-tunnels" "$root/tunnels/cloud-swe-tunnels.new"
      mv "$root/tunnels/cloud-swe-tunnels.new" "$root/tunnels/cloud-swe-tunnels"
      install -m 644 "$release/deploy/$tunnels.service" $unit
      systemctl daemon-reload
      systemctl enable --quiet $tunnels
      systemctl restart $tunnels
    fi
  }

  # A snapshot is made with the service's key, so a first one needs it to run. One that runs already is replaced only
  # after that: a provider may have no machine, and a deploy that ends here leaves the service that knows today's sandboxes.
  systemctl is-active --quiet $tunnels || replace_tunnels

  # What new sandboxes start from, made again when a part of it has changed, or its name or the account. The recipe of
  # another provider is no part of it.
  for provider in "${providers[@]}"; do
    recipe=$({ grep -vE '/image/(boat|instabox)\.sh$' "$release/bin/recipe" && grep "/image/$provider\.sh\$" "$release/bin/recipe" &&
      cat $keys/ca/ca.crt && ssh-keygen -y -f $keys/ssh.key && grep -E "^${provider^^}_(API_KEY|SNAPSHOT)=" /etc/cloud-swe.env; } |
      sha256sum | cut -d ' ' -f 1)

    if [[ $(cat "$root/$provider-snapshot" 2>/dev/null) != "$recipe" ]]; then
      echo "Saving the snapshot that sandboxes at $provider start from. This takes some minutes."
      systemd-run --quiet --pipe --wait --collect --uid=cloud-swe --gid=cloud-swe --property=EnvironmentFile=/etc/cloud-swe.env \
        --working-directory="$release/server" "$release/bun" scripts/snapshot.ts "$provider" "$release/bin/sandbox-exec" "$release/bin/tunnels-guest"
      echo "$recipe" >"$root/$provider-snapshot"
    fi
  done

  replace_tunnels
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
