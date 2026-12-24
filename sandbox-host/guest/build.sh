#!/bin/sh
# Builds the static x86-64 program, on macOS or Linux, and prints its path. Needs rustup.
set -eu
cd "$(dirname "$0")"

target=x86_64-unknown-linux-musl
cargo build --release --locked --target "$target" --target-dir target >&2
echo "$PWD/target/$target/release/cswe-exec"
