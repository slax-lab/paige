#!/bin/bash
# Builds the .deb, the .rpm, the AppImage and paige-host for Linux x86_64 in Docker.
# Usage: packaging/linux.sh. PAIGE_SERVER sets the address of the account server.
# The Docker volumes paige-linux-* keep the build cache.
set -euo pipefail
cd "$(dirname "$0")/.."
out=$PWD/dist-packages/linux
target=x86_64-unknown-linux-gnu
docker build --target compile -t paige-linux-compile packaging/linux
docker build --platform linux/amd64 --target bundle -t paige-linux-bundle packaging/linux
rm -rf "$out"
mkdir -p "$out"

# The containers get a copy of the source files, so they do not touch node_modules and target of this computer.
git ls-files -z --cached --others --exclude-standard | COPYFILE_DISABLE=1 tar --no-xattrs -cf - --null -T - |
  docker run --rm -i -e PAIGE_SERVER -e CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}" \
    -v paige-linux-work:/work -v paige-linux-cargo:/root/.cargo/registry paige-linux-compile bash -euc '
      find . -mindepth 1 -maxdepth 1 ! -name target ! -name node_modules -exec rm -rf {} +
      tar -xf -
      npm ci --no-audit --no-fund
      npx tauri build --no-bundle --target "$1" </dev/null
      cargo build --release -p paige-host --target "$1" </dev/null
      # The program uses only parts that the app has too, so the list of the app covers it.
      node -e "import(\"./scripts/licences.mjs\").then(({ collect }) => console.log(JSON.stringify(collect(), null, 2)))" >"target/$1/release/licences.json"
    ' _ $target

docker run --rm -v paige-linux-work:/work -v paige-linux-tools:/root/.cache \
  -v paige-linux-node:/work/node_modules -v "$out:/out" paige-linux-bundle bash -euc '
    npm ci --no-audit --no-fund
    rm -rf "target/$1/release/bundle"
    npx tauri bundle --bundles deb,rpm --target "$1"
    # An emulator does not start a program with the three marker bytes of an AppImage. The first run downloads the tool.
    plugin=/root/.cache/tauri/linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage
    npx tauri bundle --bundles appimage --target "$1" || {
      dd if=/dev/zero of="$plugin" bs=1 seek=8 count=3 conv=notrunc status=none
      npx tauri bundle --bundles appimage --target "$1"
    }
    cp target/$1/release/bundle/deb/*.deb target/$1/release/bundle/rpm/*.rpm target/$1/release/bundle/appimage/*.AppImage /out/
    version=$(node -p "require(\"./package.json\").version")
    tar -czf "/out/paige-host_${version}_linux_x86_64.tar.gz" --owner=0 --group=0 -C "target/$1/release" paige-host licences.json
  ' _ $target
ls -lh "$out"
