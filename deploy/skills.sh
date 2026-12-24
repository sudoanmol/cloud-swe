#!/usr/bin/env bash
# Copies your skills (~/.agents/skills) to the server, for every chat to use, and removes there what you removed here.
set -euo pipefail

usage='usage: deploy/skills.sh <ssh host> [--exclude <name>]...'
host=${1:?$usage}
shift
excluded=' '

while [[ $# -gt 0 ]]; do
  [[ $1 == --exclude && -n ${2:-} ]] || { echo "$usage" >&2; exit 1; }
  excluded+="$2 "
  shift 2
done

cd ~/.agents/skills
shopt -s nullglob
rules=()

for skill in */SKILL.md; do
  name=${skill%/SKILL.md}
  # A link may lead out of the folder, so none is copied.
  [[ $excluded == *" $name "* || -L $name ]] || rules+=("--include=/$name/")
done

if [[ ${#rules[@]} -eq 0 ]]; then
  echo 'There are no skills to copy.' >&2
  exit 1
fi

# `*/` at the top leaves out every other folder.
to=/var/lib/cloud-swe/skills
ssh "$host" "sudo install -d -o cloud-swe -g cloud-swe -m 700 $to"
rsync -rlptz --delete --delete-excluded --safe-links --exclude=.DS_Store "${rules[@]}" '--exclude=/*' --rsync-path='sudo rsync' ./ "$host:$to/"
ssh "$host" "sudo chown -R cloud-swe:cloud-swe $to"
echo "Copied ${#rules[@]} skills."
