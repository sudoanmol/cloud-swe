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
#
# A saved image is never replaced. To throw a bad one away, take its key from the job's log:
#   gh cache delete <key> --ref refs/pull/<number>/merge   (or --ref refs/heads/main)
set -euo pipefail

data=/srv/cswe

case $1 in
  restore)
    disk=$2
    archive=$3
    # As install.sh does it, which then finds the disk ready and the image on it.
    sudo mkdir -p "$data"
    openssl rand -hex 32 | sudo sandbox-host/deploy/format.sh "$disk" cswe-data "$data"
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
