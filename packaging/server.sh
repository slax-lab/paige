#!/bin/bash
# Packs the account server for tests on this Mac: one folder with a double-click start.
# Usage: packaging/server.sh
set -euo pipefail
cd "$(dirname "$0")/.."
out="dist-packages/server-macos"
cargo build --release -p paige-server --target aarch64-apple-darwin --target x86_64-apple-darwin
rm -rf "$out"
mkdir -p "$out"
lipo -create -output "$out/paige-server" target/{aarch64,x86_64}-apple-darwin/release/paige-server
codesign --force --sign - "$out/paige-server"
cp "packaging/server/Start Paige Server.command" "$out/"
ls -lh "$out"
