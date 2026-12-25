#!/usr/bin/env bash
# Keeps the VM image of sandbox-vm's server from one CI run to the next (ci.yml), so that only a change to what goes into
# it builds it again, which takes about four minutes.
#
#   sandbox-image.sh restore <disk> <archive>   before the deploy
#   sandbox-image.sh pack <archive>             after it
#
# The archive holds the image and the certificate authority built into it, with its private key. The repo's caches can be
# read by anyone who opens a pull request, which is safe: that authority is made on a throwaway runner, and only the VMs of
# such runs trust it. Never pack a server that holds anybody's sandboxes.
set -euo pipefail

data=/srv/cswe

case $1 in
  restore)
    disk=$2
    archive=$3
    # install.sh formats and builds in one go, leaving no moment in between. So this does its formatting, and install.sh
    # then finds a disk that is ready, with the image in it. A run without an archive takes install.sh's own path, and any
    # change to install.sh is such a run.
    sudo apt-get install -y -qq cryptsetup xfsprogs >/dev/null
    key=$(openssl rand -hex 32)
    printf %s "$key" | sudo cryptsetup luksFormat --batch-mode --type luks2 --key-file - "$disk"
    printf %s "$key" | sudo cryptsetup open --type luks2 --key-file - --allow-discards "$disk" cswe
    sudo mkfs.xfs -q -m reflink=1 /dev/mapper/cswe
    sudo cryptsetup config "$disk" --label cswe-data
    sudo mkdir -p "$data"
    sudo mount -o noatime,uquota /dev/mapper/cswe "$data"
    sudo udevadm trigger --settle "$disk"
    zstd -dc "$archive" | sudo tar -C "$data" --sparse -xf -
    ;;
  pack)
    # The disk in the image is 40 GB of mostly holes, which tar would otherwise write out.
    sudo tar -C "$data" --sparse -cf - ca images | zstd -T0 -q -f -o "$2"
    ls -l "$2"
    ;;
  *)
    echo "usage: $0 restore <disk> <archive> | pack <archive>" >&2
    exit 1
    ;;
esac
