#!/bin/sh
# Builds the static Linux program, on macOS or Linux, and prints its path. Needs rustup.
set -eu
cd "$(dirname "$0")"

target=${1:-x86_64-unknown-linux-musl}
cargo build --release --locked --target "$target" --target-dir target >&2
echo "$PWD/target/$target/release/tunnels-guest"
