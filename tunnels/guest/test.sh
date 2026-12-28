#!/bin/sh
# Checks the format, lints and runs the tests, in a Linux container. The two volumes keep downloads and builds.
# Builds are shared by every checkout, and cargo goes by the age of a file: from a new copy it builds this one's.
# The tests change owners and read other programs' state, so they need root and an account called `user`.
set -eu
cd "$(dirname "$0")"

docker run --rm --init \
  --volume "$PWD:/checkout:ro" \
  --volume tunnels-guest-toolchain:/usr/local \
  --volume tunnels-guest-target:/target --env CARGO_TARGET_DIR=/target \
  --tmpfs /small:size=64k,mode=777 \
  rust:1.100.1-slim@sha256:ad7ede69a91f2774ba938f9beeb7971568f056854f269b7be7b27cfb4d72062e sh -euc '
    useradd --create-home --shell /bin/bash user
    groupadd --users user extra
    cp -r /checkout /src
    cd /src
    cargo fmt --check
    cargo clippy --locked --all-targets -- -D warnings
    cargo test --locked
  '
