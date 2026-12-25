#!/usr/bin/env bash
# Makes the release it is in the running one, on Ubuntu 24.04. Harmless to run again, also while sandboxes run.
# With a disk as its argument it also makes that disk the encrypted data disk, with the key from standard input.
set -euo pipefail
umask 022

release=$(cd "$(dirname "$0")/.." && pwd)
device=${1:-}
label=cswe-data
data=/srv/cswe
port=7070

fail() {
  echo "$1" >&2
  exit 1
}

. /etc/os-release
if [[ -e /etc/cswe/host.env ]]; then . /etc/cswe/host.env; fi
if [[ -n $device && ${LOOP_DISK:-} != yes ]] && lsblk -nrso TYPE "$device" | grep -q '^loop'; then
  fail "$device is a file on another disk (a loop device), and a server that runs out of memory can freeze on one. Use a disk or a partition of its own. Only for a test: LOOP_DISK=yes in /etc/cswe/host.env."
fi
[[ $ID$VERSION_ID == ubuntu24.04 && $(uname -m) == x86_64 ]] || fail 'This needs Ubuntu 24.04 on x86-64.'
[[ -e /dev/kvm ]] || fail 'This needs /dev/kvm: turn on virtualization, or use a machine that has it.'
# shellcheck disable=SC2086
"$release/bin/cswe-host" ${OPTIONS:-} -check-kernel || fail 'Get it with: apt-get update && apt-get full-upgrade && reboot'

export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
# A new server installs its first updates for a while.
wait_for_lock=(-o DPkg::Lock::Timeout=1800)
apt-get "${wait_for_lock[@]}" update -qq
apt-get "${wait_for_lock[@]}" install -y -qq cryptsetup curl debootstrap dnsmasq-base jq nftables openssl systemd-container xfsprogs >/dev/null
dpkg --compare-versions "$(dpkg-query -W -f '${Version}' dnsmasq-base)" ge 2.90-2ubuntu0.4 || fail 'This server gets an old dnsmasq. Point apt at another Ubuntu mirror.'
# Its own rules would replace ours.
systemctl disable --quiet --now nftables

# A static build, so no library update asks for its restart. Old sandboxes keep the version they run on.
hypervisor=/opt/cswe/bin/cloud-hypervisor-55.0
if [[ ! -x $hypervisor ]]; then
  mkdir -p /opt/cswe/bin
  curl -fsSL -o "$hypervisor.new" https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/v55.0/cloud-hypervisor-static
  echo "ce7133bf535ed5a4e2a63ea1f26025445a5b1241f73ddfb81ff2fbcb2e803a59  $hypervisor.new" | sha256sum --check --status
  chmod 755 "$hypervisor.new"
  mv "$hypervisor.new" "$hypervisor"
fi

install -d -m 700 /etc/cswe /etc/cswe/firewall.d
[[ -s /etc/cswe/token ]] || (umask 077 && openssl rand -hex 32 >/etc/cswe/token)

cat >/etc/sysctl.d/60-cswe.conf <<'CONF'
net.ipv4.ip_forward = 1
# Linux announces a new device's address a moment before it can be used. dnsmasq sometimes tried in between, and never
# again, so that sandbox had no DNS.
net.ipv4.ip_nonlocal_bind = 1
vm.swappiness = 10
# A sandbox can write 8 GB as it goes to sleep. Left to pile up in memory, that kept the others' small writes waiting for
# 40 seconds.
vm.dirty_background_bytes = 67108864
vm.dirty_bytes = 268435456
CONF
sysctl --quiet --load /etc/sysctl.d/60-cswe.conf

# Large pages for the memory of a VM that booted, which is shared. Private memory gets them without this.
echo 'w /sys/kernel/mm/transparent_hugepage/shmem_enabled - - - - advise' >/etc/tmpfiles.d/cswe.conf
systemd-tmpfiles --create /etc/tmpfiles.d/cswe.conf

install -D -m 644 /dev/stdin /etc/systemd/journald.conf.d/cswe.conf <<'CONF'
[Journal]
SystemMaxUse=500M
CONF

# An update of a library must never restart a VM.
install -D -m 644 /dev/stdin /etc/needrestart/conf.d/cswe.conf <<'CONF'
$nrconf{override_rc}{qr(^cswe-vm@)} = 0;
CONF

# Updates restart the network for a moment, so they come at night too.
install -D -m 644 /dev/stdin /etc/systemd/system/apt-daily-upgrade.timer.d/cswe.conf <<'CONF'
[Timer]
OnCalendar=
OnCalendar=*-*-* 09:30 UTC
RandomizedDelaySec=0
Persistent=false
CONF

# Once a week the disk is told which space is free, at night, because all writes wait for some seconds meanwhile. Ubuntu's
# own service passes over a disk that isn't in /etc/fstab. Not of the small pieces that memory images leave: there are so
# many that it would go on for hours.
install -D -m 644 /dev/stdin /etc/systemd/system/fstrim.service.d/cswe.conf <<CONF
[Service]
ExecStartPost=-/sbin/fstrim --verbose --quiet-unsupported --minimum 1M $data
CONF
install -D -m 644 /dev/stdin /etc/systemd/system/fstrim.timer.d/cswe.conf <<'CONF'
[Timer]
OnCalendar=
OnCalendar=Mon 09:00 UTC
AccuracySec=1min
RandomizedDelaySec=0
Persistent=false
CONF

mkdir -p "$data"

if [[ -n $device && ! -e /dev/disk/by-label/$label ]]; then
  [[ -b $device ]] || fail "$device is not a disk."
  # Without -a, wipefs only lists what it finds.
  [[ -z $(wipefs "$device") && $(lsblk -nro NAME "$device" | wc -l) == 1 ]] || fail "$device isn't empty, so it stays as it is. If only an earlier try of this is on it, clear it with: wipefs --all $device"
  key=$(cat)
  [[ ${#key} -ge 32 ]] || fail 'The key for the disk is missing on standard input.'
  # printf is part of the shell, so no other process sees the key.
  printf %s "$key" | cryptsetup luksFormat --batch-mode --type luks2 --key-file - "$device"
  printf %s "$key" | cryptsetup open --type luks2 --key-file - --allow-discards "$device" cswe
  unset key
  mkfs.xfs -q -m reflink=1 /dev/mapper/cswe
  # Last, because it says that the disk is ready.
  cryptsetup config "$device" --label "$label"
  # As cswe-host does after a restart (host/data.go).
  mount -o noatime,uquota /dev/mapper/cswe "$data"
  udevadm trigger --settle "$device"
fi

if mountpoint --quiet "$data"; then
  if [[ ! -e $data/swap ]]; then
    (umask 077 && fallocate -l 16G "$data/swap.new")
    mkswap --quiet "$data/swap.new"
    mv "$data/swap.new" "$data/swap"
  fi
  grep -q "^$data/swap " /proc/swaps || swapon "$data/swap"

  # The authority that signs for hosts with a header rule. Its private key never leaves this disk.
  if [[ ! -e $data/ca/key.pem ]]; then
    install -d -m 700 "$data/ca"
    (umask 077 && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
      -subj '/CN=Cloud SWE sandboxes' -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
      -addext 'keyUsage=critical,keyCertSign' -keyout "$data/ca/key.new" -out "$data/ca/ca.crt" 2>/dev/null)
    mv "$data/ca/key.new" "$data/ca/key.pem"
  fi

  "$release/image/build.sh" "$release" "$data"
else
  echo 'The data disk is locked. The app server unlocks it; run this again then if the image changed.'
fi

ln -sfn "$release" /opt/cswe/current
install -m 644 "$release"/deploy/cswe-{firewall,dns,host,vm@,reboot}.service "$release/deploy/cswe-reboot.timer" /etc/systemd/system/
# All sandboxes together leave 4 GB to the server's own programs, whatever its size: at most 3 GB for the proxy (1.4 was
# the most measured) and 0.7 for the system. With the proxy at its most and an app server beside it, it is too little, and
# they swap as well. host/room.go starts to make room before this.
install -m 644 /dev/stdin /etc/systemd/system/cswe.slice <<CONF
[Unit]
Description=All sandboxes together

[Slice]
MemoryMax=$(($(awk '/^MemTotal/ { print $2 }' /proc/meminfo) - (4 << 20)))K
CONF
systemctl daemon-reload
systemctl enable --quiet cswe-firewall cswe-dns cswe-host
systemctl enable --quiet --now cswe-reboot.timer
systemctl restart apt-daily-upgrade.timer fstrim.timer
systemctl restart cswe-firewall cswe-dns cswe-host

if command -v tailscale >/dev/null && tailscale status >/dev/null 2>&1; then
  tailscale serve --bg --https=$port "http://127.0.0.1:$port"
else
  echo 'Not on the tailnet yet, so only this server reaches the API. See deploy/README.md.'
fi

for _ in $(seq 30); do
  if [[ $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/v1/health") == 401 ]]; then
    ls -1dt /opt/cswe/releases/* | tail -n +4 | xargs -r rm -rf
    echo "Running $(basename "$release")."
    exit 0
  fi
  sleep 1
done

journalctl -u cswe-host -n 30 --no-pager
fail "$(basename "$release") does not answer."
