#!/bin/bash
# Tests the firewall, the DNS server's settings, the reboot script and the installer's choice of a disk, in a container with a network of its own.
set -euo pipefail
cd "$(dirname "$0")"
if [[ ${1:-} != inside ]]; then
  exec docker run --rm --privileged -v "$PWD:/deploy:ro" alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f /bin/sh -c \
    'apk add -q bash coreutils curl dnsmasq findutils iproute2 jq nftables python3 && exec bash /deploy/test.sh inside'
fi

fail() {
  echo "FAIL $1" >&2
  exit 1
}

# A sandbox is a network namespace behind the device cs1. The DNS server that dnsmasq asks answers nothing.
mkdir -p /etc/cswe/firewall.d
ip netns add sandbox
ip link add cs1 type veth peer name eth0 netns sandbox
ip address add 10.200.0.5/30 dev cs1
ip link set cs1 up
ip -n sandbox address add 10.200.0.6/30 dev eth0
ip -n sandbox link set eth0 up
ip -n sandbox route add default via 10.200.0.5
nft -f firewall.nft
nft -f firewall.nft
dnsmasq --test --conf-file=dnsmasq.conf 2>/dev/null || fail 'dnsmasq refuses its settings'
sed '/^server=/d' dnsmasq.conf >/tmp/dnsmasq.conf
dnsmasq --keep-in-foreground --user=root --conf-file=/tmp/dnsmasq.conf --address=/known.test/192.0.2.1 &
dns=$!
sleep 1
nft -f - <<'NFT'
table inet passed {
  counter questions { }
  chain input { type filter hook input priority 10; iifname "cs1" udp dport 53 counter name questions; }
}
NFT

cat >/tmp/ask.py <<'PY'
import socket
import time

name = b"\x05known\x04test\x00\x00\x01\x00\x01"
question = b"\x00\x07\x01\x00\x00\x01" + bytes(6) + name


def asked(kind):
    s = socket.socket(socket.AF_INET, kind)
    s.settimeout(1)
    s.connect(("10.200.0.5", 53))
    return s


# One connection, and it is answered before the many questions.
udp = asked(socket.SOCK_DGRAM)
udp.send(question)
assert udp.recv(512)[7] == 1, "no answer"
for n in range(20_000):
    try:
        udp.send(question)
    except OSError:
        time.sleep(0.001)

held = []
try:
    for _ in range(12):
        held.append(asked(socket.SOCK_STREAM))
except TimeoutError:
    pass
assert 1 <= len(held) <= 4, f"{len(held)} connections for questions at once"
PY
ip netns exec sandbox python3 /tmp/ask.py || fail 'the limits on questions'
passed=$(nft -j list counter inet passed questions | jq '[.nftables[].counter.packets // empty][0]')
((passed > 100 && passed < 5000)) || fail "$passed of 20000 questions came through"

# A new device's address is announced a moment before its route is there. Here dnsmasq always tries in between.
grep '^net.ipv4.ip_nonlocal_bind' install.sh >/tmp/sysctl.conf || fail 'install.sh lets no program use an address so early'
sysctl -q -p /tmp/sysctl.conf
kill -STOP $dns
ip link add cs2 type veth peer name other
ip address add 10.200.0.9/30 dev cs2
ip link set cs2 up
ip route delete local 10.200.0.9 dev cs2 table local
kill -CONT $dns
sleep 0.5
ip route add local 10.200.0.9 dev cs2 table local src 10.200.0.9
[[ $(ss -Hltun src 10.200.0.9 | wc -l) == 2 ]] || fail 'a new device got no DNS'

# The installer takes no disk that is a file on another one. This container isn't Ubuntu, so any other disk fails after that.
mkdir -p /tmp/disks
printf '#!/bin/sh\n[ "$*" = "-nrso TYPE /dev/some" ] && printf "%%s\\n" part "$KIND"\n' >/tmp/disks/lsblk
chmod +x /tmp/disks/lsblk
refuses() { [[ $(KIND=$1 PATH=/tmp/disks:$PATH bash install.sh /dev/some 2>&1) == *'loop device'* ]]; }
refuses loop || fail 'the installer takes a loop device'
! refuses disk || fail 'the installer refuses a real disk'
echo 'LOOP_DISK=yes' >/etc/cswe/host.env
! refuses loop || fail 'a test gets no loop device'
rm /etc/cswe/host.env

# The reboot script, on a server of commands that only say what they were asked.
mkdir -p /etc/cswe /tmp/bin
echo token >/etc/cswe/token
# It reads its settings first, as the real one does: whoever writes them would fail otherwise, now and then.
# shellcheck disable=SC2016
printf '#!/bin/sh\ncat >/dev/null\ncat /tmp/health\n' >/tmp/bin/curl
printf '#!/bin/sh\necho "$@" >>/tmp/asked\n' >/tmp/bin/systemctl
chmod +x /tmp/bin/*
reboots() {
  rm -f /tmp/asked
  echo "$1" >/tmp/health
  PATH=/tmp/bin:$PATH bash reboot-if-idle.sh
  [[ -e /tmp/asked ]]
}
busy='{"status":"ready","working":1}'
! reboots '{"status":"ready","working":0}' || fail 'it restarts for nothing'
touch /run/reboot-required
! reboots "$busy" || fail 'it restarts while a sandbox works'
reboots '{"status":"ready","working":0}' || fail "it doesn't restart when nothing works"
reboots '{"status":"locked"}' || fail "it doesn't restart while it is locked"
touch -d '2 days ago' /run/cswe-reboot-waits
! reboots "$busy" || fail 'it restarts too early'
touch -d '4 days ago' /run/cswe-reboot-waits
reboots "$busy" || fail 'it waits for ever'
echo ok
