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

# install.sh formats the disk and builds the image in one go, leaving no moment in between to put an image there. So
# restore formats the disk itself, and install.sh then finds it ready. These are install.sh's own commands, and this stops
# when one of them changes there. It doesn't notice a new command beside them.
format=(cryptsetup luksFormat --batch-mode --type luks2 --key-file -)
open=(cryptsetup open --type luks2 --key-file - --allow-discards)
mkfs=(mkfs.xfs -q -m reflink=1 /dev/mapper/cswe)
mount=(mount -o 'noatime,uquota' /dev/mapper/cswe)
for command in "${format[*]} \"\$device\"" "${open[*]} \"\$device\" cswe" "${mkfs[*]}" "${mount[*]} \"\$data\""; do
  grep -qF -- "$command" sandbox-host/deploy/install.sh || {
    echo "install.sh no longer runs \`$command\`: make $0 format the disk the same way." >&2
    exit 1
  }
done

case $1 in
  restore)
    disk=$2
    archive=$3
    sudo apt-get install -y -qq cryptsetup xfsprogs >/dev/null
    key=$(openssl rand -hex 32)
    printf %s "$key" | sudo "${format[@]}" "$disk"
    printf %s "$key" | sudo "${open[@]}" "$disk" cswe
    sudo "${mkfs[@]}"
    sudo cryptsetup config "$disk" --label cswe-data
    sudo mkdir -p "$data"
    sudo "${mount[@]}" "$data"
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
