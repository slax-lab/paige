#!/bin/bash
# Builds the app for the iOS simulator. For a real iPhone, see packaging/README.md.
# Usage: packaging/ios.sh. PAIGE_SERVER sets the address of the account server.
set -euo pipefail
cd "$(dirname "$0")/.."
out=dist-packages/ios
npx tauri ios build --ci --target aarch64-sim
rm -rf "$out"
mkdir -p "$out"
cp -R src-tauri/gen/apple/build/arm64-sim/Paige.app "$out/"
plutil -extract CFBundleShortVersionString raw "$out/Paige.app/Info.plist"
ls -lh "$out"
