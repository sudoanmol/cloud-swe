#!/usr/bin/env bash
# Tells the data disk which space is free: trim.sh <mount point>. A part at a time, because all writes wait meanwhile:
# a whole disk at once held them up for 4 seconds. Not of the small pieces that memory images leave: there are so many
# that it would go on for hours.
set -euo pipefail

part=$((16 << 30))
size=$(df --output=size --block-size=1 "$1" | tail -1)
for ((at = 0; at < size; at += part)); do
  /sbin/fstrim --offset "$at" --length "$part" --minimum 1M "$1"
  sleep 1
done
