#!/usr/bin/env bash
# Build the two local, architecture-specific network helpers from locked sources.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
mkdir -p .build
stage=$(mktemp -d "$root/.build/stage.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
(
  cd native/bridge-go
  CGO_ENABLED=0 go build -trimpath -mod=readonly -ldflags='-s -w' -o "$stage/bridge-go" .
)
target="${CARGO_TARGET_DIR:-$root/.build/cargo}"
cargo build --release --locked --manifest-path native/bridge-iroh/Cargo.toml --target-dir "$target"
cp "$target/release/bridge-iroh" "$stage/bridge-iroh"
for helper in bridge-go bridge-iroh; do
  chmod 700 "$stage/$helper"
  mv "$stage/$helper" ".build/$helper"
done
