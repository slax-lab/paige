#!/bin/bash
# Builds Paige for macOS: one app and one disk image for Apple silicon and Intel.
# Usage: packaging/macos.sh [target]. A target such as aarch64-apple-darwin is faster for a local check.
# PAIGE_SERVER sets the address of the account server.
# APPLE_SIGNING_IDENTITY sets the certificate. The default is the first Developer ID certificate of this Mac.
set -euo pipefail
cd "$(dirname "$0")/.."
target=${1:-universal-apple-darwin}
out=dist-packages/macos
# The keychain knows an app by its certificate. An ad-hoc signature has none, so macOS asks for the password after each update.
if [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  APPLE_SIGNING_IDENTITY=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: .*\)"$/\1/p' | sed -n 1p)
fi
if [ -n "$APPLE_SIGNING_IDENTITY" ]; then
  export APPLE_SIGNING_IDENTITY
else
  unset APPLE_SIGNING_IDENTITY
  echo "There is no Developer ID certificate. The app gets an ad-hoc signature, for tests only." >&2
fi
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
