#!/bin/bash
# Builds one APK for arm64 and armv7. The debug key of this computer signs it, for tests only.
# Usage: packaging/android.sh. Needs JDK 21, the Android SDK (platform 36) and the NDK.
# PAIGE_SERVER sets the address of the account server.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -d /opt/homebrew/opt/openjdk@21 ]; then export JAVA_HOME=${JAVA_HOME:-/opt/homebrew/opt/openjdk@21}; fi
export ANDROID_HOME=${ANDROID_HOME:-$HOME/Library/Android/sdk}
export NDK_HOME=${NDK_HOME:-$(ls -d "$ANDROID_HOME"/ndk/* | tail -1)}
out=dist-packages/android
npx tauri android build --ci --apk --target aarch64 armv7
rm -rf "$out"
mkdir -p "$out"
cp src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk "$out/Paige.apk"
"$(ls -d "$ANDROID_HOME"/build-tools/* | tail -1)/apksigner" verify --print-certs "$out/Paige.apk" | head -1
unzip -l "$out/Paige.apk" 'lib/*'
