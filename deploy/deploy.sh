#!/usr/bin/env bash
# Path: deploy/deploy.sh
# Used by: a person or an agent, from any checkout: `deploy/deploy.sh <ssh host> [commit]`.
# Purpose: Sends one commit (HEAD by default) to the server over SSH and runs it there. Deploying an older commit is the way back.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

host=${1:?usage: deploy/deploy.sh <ssh host> [commit]}

if [[ $# -eq 1 && -n $(git status --porcelain) ]]; then
  echo 'Commit first: a release is a commit.' >&2
  exit 1
fi

release=$(git rev-parse --short=12 "${2:-HEAD}^{commit}")
upload=/tmp/cloud-swe-$release.tar.gz

# Only what runs there. The rest of the repository stays here.
git archive --format=tar.gz "$release" .bun-version bunfig.toml package.json bun.lock protocol server deploy |
  ssh "$host" "cat > $upload"

# Unpacked over an earlier copy of the same commit, never in place of it: the server may be running from it.
ssh "$host" "sudo bash -c 'set -euo pipefail; to=/opt/cloud-swe/releases/$release; mkdir -p \$to; touch \$to; \
tar -xzf $upload -C \$to; rm $upload; bash \$to/deploy/install.sh'"
