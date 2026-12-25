#!/usr/bin/env bash
# Builds the disk and kernel that new sandboxes start from, unless the current one was made from the same recipe:
# what server/scripts/e2b-template.ts installs, on plain Ubuntu, with the helper, our certificate and a kernel.
# Usage: build.sh <release> <data folder>
set -euo pipefail

release=$1
data=$2
recipe=$release/image
name=$(sha256sum "$recipe/build.sh" "$recipe/setup.sh" "$recipe"/files/* "$release"/bin/cswe-exec* "$data/ca/ca.crt" |
  cut -d ' ' -f 1 | sha256sum | head -c 12)
image=$data/images/$name
# Ubuntu's own servers can be slow from here, so /etc/cswe/mirror may name one nearby. Sandboxes use it too.
mirror=$(cat /etc/cswe/mirror 2>/dev/null || echo http://archive.ubuntu.com/ubuntu)

if [[ $(readlink "$data/images/current" 2>/dev/null) == "$name" ]]; then
  exit 0
fi

echo "Building image $name. This takes about 10 minutes."
work=$data/images/$name.new
root=$work/root
umount -R "$root" 2>/dev/null || true
rm -rf "$work"
mkdir -p "$root"
# While it is built, a program in there can belong to the real root.
chmod 700 "$work"
trap 'umount -R "$root" 2>/dev/null || true; rm -rf "$work"' EXIT

truncate -s 40G "$work/disk.ext4"
# The file is all holes already, so nothing has to write its tables, now or in each sandbox.
mkfs.ext4 -q -m 1 -E assume_storage_prezeroed=1 "$work/disk.ext4"
mount -o loop,discard "$work/disk.ext4" "$root"

debootstrap --variant=minbase --components=main,universe \
  --include=systemd,systemd-sysv,udev,dbus,sudo,ca-certificates,curl,gnupg,iproute2,iputils-ping,kmod,locales,less,nano,procps,util-linux \
  noble "$root" "$mirror" >"$work/log"

mkdir "$root/setup"
cp "$recipe"/files/* "$release"/bin/cswe-exec* "$recipe/setup.sh" "$data/ca/ca.crt" "$root/setup/"

# What setup.sh installs comes from many places and runs as root, so that is root of a container: it has users, processes
# and devices of its own, and none of this server's. It shares the network, but reaches nothing on the loopback device
# except the DNS server, and nothing in the sandboxes' network, the tailnet or the provider's own addresses for this
# server. The files belong to the right users of the image all the same.
closed='127.0.0.0/8 ::1/128 10.200.0.0/16 100.64.0.0/10 fd7a:115c:a1e0::/48 169.254.0.0/16 fe80::/10'
inside() {
  SYSTEMD_NSPAWN_TMPFS_TMP=0 systemd-nspawn --quiet --directory="$root" --private-users=pick --private-users-ownership=map \
    --register=no --as-pid2 --console=pipe --timezone=off --link-journal=no --setenv=LANG=C.UTF-8 --setenv=MIRROR="$mirror" \
    "--property=IPAddressDeny=$closed" --property=IPAddressAllow=127.0.0.53/32 "$@" </dev/null
}
inside --resolv-conf=replace-host /bin/bash /setup/setup.sh >>"$work/log" 2>&1 || {
  tail -n 40 "$work/log" >&2
  exit 1
}
# Read from in there, because a link would lead out of here.
inside --resolv-conf=off /bin/sh -c 'cat /boot/vmlinuz-*' >"$work/vmlinuz"
rm -rf "$root/setup"

fstrim "$root"
umount -R "$root"
rm -rf "$root"
trap - EXIT
sync "$work/disk.ext4" "$work/vmlinuz"
mv "$work" "$image"
ln -sfn "$name" "$data/images/current.new"
mv -T "$data/images/current.new" "$data/images/current"
# Sandboxes have copies of their own, so an older image is of no use.
find "$data/images" -mindepth 1 -maxdepth 1 -type d ! -name "$name" -exec rm -rf {} +
echo "Built image $name, $(du -h "$image/disk.ext4" | cut -f1)."
