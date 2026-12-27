#!/usr/bin/env bash
# Sends one commit (HEAD by default) to the server over SSH and runs it there. Deploying an older commit is the way
# back.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

host=${1:?usage: deploy/deploy.sh <ssh host> [commit]}

if [[ $# -eq 1 && -n $(git status --porcelain) ]]; then
  echo 'Commit first: a release is a commit.' >&2
  exit 1
fi

release=$(git rev-parse --short=12 "${2:-HEAD}^{commit}")
upload=/tmp/cloud-swe-$release.tar.gz
staging=$(mktemp -d)
trap 'rm -rf "$staging"' EXIT
# The release's folder gets its mode.
chmod 755 "$staging"

# Only what runs there. The rest of the repository stays here.
files=(.bun-version bunfig.toml package.json tsconfig.json bun.lock protocol server deploy)
# An older commit has nothing for Boat.
git cat-file -e "$release:sandbox-host/image/boat.sh" 2>/dev/null && boat=yes || boat=
git archive "$release" "${files[@]}" ${boat:+sandbox-host/image} | tar -xf - -C "$staging"

# For sandboxes at Boat, two programs of the same commit: one for the server and one for the sandboxes.
if [[ $boat ]] && ssh -n "$host" "sudo grep -qsE '^BOAT_API_KEY=.*[[:alnum:]]' /etc/cloud-swe.env"; then
  machine=$(ssh -n "$host" uname -m)
  source=$staging/source
  mkdir "$source" "$staging/bin"
  git archive "$release" sandbox-host | tar -xf - -C "$source"
  cp "$("$source/sandbox-host/guest/build.sh")" "$staging/bin/"
  # The same commit gives the same program, so an update that doesn't touch it restarts nothing.
  (cd "$source/sandbox-host/host" && CGO_ENABLED=0 GOOS=linux GOARCH=$(sed 's/x86_64/amd64/; s/aarch64/arm64/' <<<"$machine") \
    go build -trimpath -buildvcs=false -ldflags '-s -w' -o "$staging/bin/cswe-host" .)
  # What sandboxes there start from: the snapshot is made again when one of these has changed.
  git ls-tree -r "$release" sandbox-host/guest/src sandbox-host/guest/Cargo.toml sandbox-host/guest/Cargo.lock \
    sandbox-host/image/boat.sh sandbox-host/image/files/sandbox.sh server/scripts/e2b-template/runc >"$staging/bin/recipe"
  rm -rf "$source"
fi

COPYFILE_DISABLE=1 tar --no-xattrs -czf - -C "$staging" . | ssh "$host" "cat > $upload"

# Unpacked over an earlier copy of the same commit, never in place of it: the server may be running from it.
ssh "$host" "sudo bash -c 'set -euo pipefail; to=/opt/cloud-swe/releases/$release; mkdir -p \$to; touch \$to; \
tar -xzf $upload --no-same-owner -C \$to; rm $upload; bash \$to/deploy/install.sh'"
