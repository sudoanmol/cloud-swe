#!/usr/bin/env bash
# Makes an empty disk the encrypted data disk, with the key from standard input, and mounts it. For install.sh, and for CI,
# which then puts a saved image on it (.github/sandbox-image.sh).
# Usage: format.sh <empty disk> <label> <data folder>
set -euo pipefail

device=$1
label=$2
data=$3

fail() {
  echo "$1" >&2
  exit 1
}

[[ -b $device ]] || fail "$device is not a disk."
# Without -a, wipefs only lists what it finds. Each on a line of its own, because in [[ ]] one that fails could pass for an
# empty disk.
found=$(wipefs "$device")
parts=$(lsblk -nro NAME "$device" | wc -l)
[[ -z $found && $parts == 1 ]] || fail "$device isn't empty, so it stays as it is. If only an earlier try of this is on it, clear it with: wipefs --all $device"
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
