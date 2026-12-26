#!/bin/bash
# Builds Paige for macOS: one app and one disk image for Apple silicon and Intel.
# Usage: packaging/macos.sh [target]. A target such as aarch64-apple-darwin is faster for a local check.
# PAIGE_SERVER sets the address of the account server.
set -euo pipefail
cd "$(dirname "$0")/.."
target=${1:-universal-apple-darwin}
out=dist-packages/macos
# CI=true stops the bundler from opening Finder windows.
CI=true npx tauri build --target "$target" --bundles app,dmg
bundle=target/$target/release/bundle
rm -rf "$out"
mkdir -p "$out"
cp -R "$bundle/macos/Paige.app" "$out/"
cp "$bundle"/dmg/*.dmg "$out/"
codesign --verify --deep --strict "$out/Paige.app"
# The app installs this archive when it updates itself. The name is the name of the disk image.
image=$(basename "$out"/*.dmg .dmg)
COPYFILE_DISABLE=1 tar -czf "$out/$image.app.tar.gz" -C "$out" Paige.app
lipo -archs "$out/Paige.app/Contents/MacOS/paige"
ls -lh "$out"
