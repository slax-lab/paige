#!/bin/bash
# Builds all packages for computers on this Mac, signs them and makes a draft release on GitHub.
# Usage: packaging/release.sh. People and the app see the release only after someone publishes the draft.
# TAURI_SIGNING_PRIVATE_KEY_PATH sets the update key. The default is ~/.tauri/paige.key.
set -euo pipefail
cd "$(dirname "$0")/.."
stop() { echo "$1" >&2; exit 1; }
export TAURI_SIGNING_PRIVATE_KEY_PATH=${TAURI_SIGNING_PRIVATE_KEY_PATH:-$HOME/.tauri/paige.key}
version=$(node -p 'require("./package.json").version')
commit=$(git rev-parse HEAD)

# The builds are slow, so all checks that can fail early are here.
for tool in cargo-xwin makensis docker gh; do
  command -v "$tool" >/dev/null || stop "Install $tool."
done
docker info >/dev/null 2>&1 || stop "Start Docker."
[ -z "$(git status --porcelain)" ] || stop "Commit or remove the local changes."
git fetch -q origin main
git merge-base --is-ancestor "$commit" origin/main || stop "This commit is not in origin/main."
releases=$(gh release list --limit 1000 --json tagName --jq '.[].tagName')
! grep -qxF "v$version" <<<"$releases" || stop "The release v$version exists. Change the version in package.json."
[ -f "$TAURI_SIGNING_PRIVATE_KEY_PATH" ] || stop "There is no update key at $TAURI_SIGNING_PRIVATE_KEY_PATH."
certificates=$(security find-identity -v -p codesigning)
grep -q '"Developer ID Application: ' <<<"$certificates" || stop "There is no Developer ID certificate."

rm -rf dist-packages/release
packaging/macos.sh
# With another signature, macOS asks each user for the keychain password after the update.
codesign --verify --deep --strict -R='anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13]' dist-packages/macos/Paige.app
packaging/linux.sh
packaging/windows.sh
node packaging/release.mjs dist-packages
gh release create "v$version" --draft --target "$commit" --title "Paige $version" --generate-notes dist-packages/release/*
