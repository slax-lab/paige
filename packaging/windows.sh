#!/bin/bash
# Builds the installer for Windows x64 on macOS or Linux.
# Usage: packaging/windows.sh. Needs cargo-xwin, makensis and LLVM with lld.
# cargo-xwin downloads the Microsoft SDK. Its licence is at https://go.microsoft.com/fwlink/?LinkId=2086102.
# PAIGE_SERVER sets the address of the account server.
set -euo pipefail
cd "$(dirname "$0")/.."
for directory in /opt/homebrew/opt/llvm/bin /opt/homebrew/opt/lld/bin; do
  if [ -d "$directory" ]; then PATH=$PATH:$directory; fi
done
# makensis stops with "bad_alloc" when the language of the shell is not a UTF-8 language.
export LC_ALL=en_US.UTF-8
target=x86_64-pc-windows-msvc
out=dist-packages/windows
npx tauri build --ci --runner cargo-xwin --target $target --bundles nsis
rm -rf "$out"
mkdir -p "$out"
cp target/$target/release/bundle/nsis/*-setup.exe "$out/"
cp target/$target/release/paige.exe "$out/"
file "$out"/*
