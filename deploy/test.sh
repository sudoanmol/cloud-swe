#!/usr/bin/env bash
# Runs the tunnels' service under its real unit, whose rules no other test has, and lets it connect to an SSH server on the
# internet. It installs the service, so run it only on a machine that is thrown away, as root:
#   test.sh <cloud-swe-tunnels>
set -euo pipefail
cd "$(dirname "$0")"

name=cloud-swe-tunnels
keys=/var/lib/$name
useradd --system --user-group --home-dir /var/lib/cloud-swe --no-create-home --shell /usr/sbin/nologin cloud-swe
useradd --system --home-dir $keys --no-create-home --shell /usr/sbin/nologin $name
install -D -m 755 "$1" /opt/cloud-swe/tunnels/cloud-swe-tunnels
install -d -m 700 $keys $keys/ca
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj '/CN=test' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign' \
  -keyout $keys/ca/key.pem -out $keys/ca/ca.crt 2>/dev/null
ssh-keygen -q -t ed25519 -N '' -f $keys/ssh.key
chown -R $name: $keys
install -m 644 $name.service /etc/systemd/system/
systemctl daemon-reload
systemctl start $name

socket=/run/$name/api.sock
for _ in $(seq 50); do [[ -S $socket ]] && break || sleep 0.1; done
address=$(getent ahostsv4 github.com | awk 'NR == 1 { print $1 }')
curl -sS --fail --unix-socket $socket -X PUT "http://tunnels/v1/sandboxes/test/early" -d "{\"chat\":\"test\",\"address\":\"$address:22\"}"
echo

# GitHub answers and then refuses the login, so the service got there and back.
for _ in $(seq 100); do
  log=$(journalctl -u $name -o cat --no-pager)
  [[ $log != *'"reason":"no login"'* ]] || { echo 'ok: the service reaches an SSH server'; exit 0; }
  sleep 0.1
done
echo "FAILED: the service didn't reach $address" >&2
echo "$log" >&2
exit 1
