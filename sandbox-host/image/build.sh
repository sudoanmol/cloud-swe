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
trap 'umount -R "$root" 2>/dev/null || true; rm -rf "$work"' EXIT

truncate -s 40G "$work/disk.ext4"
# The file is all holes already, so nothing has to write its tables, now or in each sandbox.
mkfs.ext4 -q -m 1 -E assume_storage_prezeroed=1 "$work/disk.ext4"
mount -o loop,discard "$work/disk.ext4" "$root"

debootstrap --variant=minbase --components=main,universe \
  --include=systemd,systemd-sysv,udev,dbus,sudo,ca-certificates,curl,gnupg,iproute2,iputils-ping,kmod,locales,less,nano,procps,util-linux \
  noble "$root" "$mirror" >"$work/log"

# Its own devices and read-only views of the kernel: what a package sets up in here must not change this server.
mount -t tmpfs -o mode=755 tmpfs "$root/dev"
for device in 'null 1 3' 'zero 1 5' 'full 1 7' 'random 1 8' 'urandom 1 9' 'tty 5 0'; do
  read -r node major minor <<<"$device"
  mknod -m 666 "$root/dev/$node" c "$major" "$minor"
done
mkdir "$root/dev/pts" "$root/dev/shm"
mount -t devpts -o newinstance,ptmxmode=0666,mode=620,gid=5 devpts "$root/dev/pts"
ln -s pts/ptmx "$root/dev/ptmx"
ln -s /proc/self/fd "$root/dev/fd"
for n in 0 1 2; do ln -s "/proc/self/fd/$n" "$root/dev/$(cut -d ' ' -f $((n + 1)) <<<'stdin stdout stderr')"; done
mount -t proc proc "$root/proc"
mount -o remount,bind,ro "$root/proc"
mount --bind /sys "$root/sys"
mount -o remount,bind,ro "$root/sys"
mkdir "$root/setup"
cp "$recipe"/files/* "$release"/bin/cswe-exec* "$recipe/setup.sh" "$data/ca/ca.crt" "$root/setup/"
rm -f "$root/etc/resolv.conf"
# The file in /etc names a server on this machine's loopback, which is as good in here.
cp /etc/resolv.conf "$root/etc/resolv.conf"

chroot "$root" /usr/bin/env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LANG=C.UTF-8 MIRROR="$mirror" \
  /bin/bash /setup/setup.sh >>"$work/log" 2>&1 || {
  tail -n 40 "$work/log" >&2
  exit 1
}
rm -rf "$root/setup"

cp "$root"/boot/vmlinuz-* "$work/vmlinuz"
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
