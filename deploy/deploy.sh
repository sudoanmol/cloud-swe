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
git cat-file -e "$release:tunnels/image/boat.sh" 2>/dev/null && boat=yes || boat=
git archive "$release" "${files[@]}" ${boat:+tunnels/image} | tar -xf - -C "$staging"

# The web app is built here and goes along as its finished files, so the server installs none of its packages: their
# names are all that the locked install there asks for.
if git cat-file -e "$release:web/package.json" 2>/dev/null; then
  build=$staging/build
  mkdir "$build"
  git archive "$release" | tar -xf - -C "$build"
  (cd "$build" && bun install --frozen-lockfile --ignore-scripts && bun run --cwd web build)
  mkdir "$staging/web"
  mv "$build/web/package.json" "$build/web/dist" "$staging/web/"
  rm -rf "$build"
fi

# For sandboxes at Boat, the tunnel daemon, guest redirector, and pinned sandbox-exec binary.
if [[ $boat ]] && ssh -n "$host" "sudo grep -qsE '^BOAT_API_KEY=.*[[:alnum:]]' /etc/cloud-swe.env"; then
  machine=$(ssh -n "$host" uname -m)
  source=$staging/source
  mkdir "$source" "$staging/bin"
  git archive "$release" tunnels deploy/sandbox-exec.sh | tar -xf - -C "$source"
  bash "$source/deploy/sandbox-exec.sh" amd64 "$staging/bin/sandbox-exec"
  cp "$("$source/tunnels/guest/build.sh")" "$staging/bin/"
  # The same commit gives the same program, so an update that doesn't touch it restarts nothing.
  (cd "$source/tunnels/host" && CGO_ENABLED=0 GOOS=linux GOARCH=$(sed 's/x86_64/amd64/; s/aarch64/arm64/' <<<"$machine") \
    go build -trimpath -buildvcs=false -ldflags '-s -w' -o "$staging/bin/cloud-swe-tunnels" .)
  # What sandboxes there start from: the snapshot is made again when one of these has changed.
  git ls-tree -r "$release" deploy/sandbox-exec.sh tunnels/guest/src tunnels/guest/Cargo.toml tunnels/guest/Cargo.lock \
    tunnels/image/boat.sh tunnels/image/files/sandbox.sh tunnels/image/files/runc >"$staging/bin/recipe"
  rm -rf "$source"
fi

COPYFILE_DISABLE=1 tar --no-xattrs -czf - -C "$staging" . | ssh "$host" "cat > $upload"

# Unpacked over an earlier copy of the same commit, never in place of it: the server may be running from it.
ssh "$host" "sudo bash -c 'set -euo pipefail; to=/opt/cloud-swe/releases/$release; mkdir -p \$to; touch \$to; \
tar -xzf $upload --no-same-owner -C \$to; rm $upload; bash \$to/deploy/install.sh'"
