#!/bin/bash
# Installs the .deb from dist-packages/linux on a clean Ubuntu 24.04 in Docker and checks the app there.
# With the argument "appimage" it checks the AppImage. It also needs Node.js.
set -euo pipefail
cd "$(dirname "$0")/../.."
kind=${1:-deb}
out=$PWD/test-results/native/linux-$kind
mkdir -p "$out"
rm -rf "$out/books"
node e2e/native/books.mjs "$out/books" >/dev/null

docker build -q --platform linux/amd64 --target test -t paige-linux-test packaging/linux >/dev/null
docker run --rm --shm-size=1g -v "$PWD/e2e/native:/work/native:ro" \
  -v "$PWD/dist-packages/linux:/packages:ro" -v "$out:/out" paige-linux-test bash -euc '
    if [ "$1" = deb ]; then
      apt-get update -qq
      apt-get install -y -qq /packages/*.deb >/tmp/install.log 2>&1 || { cat /tmp/install.log; exit 1; }
      dpkg -s paige | grep -E "^(Version|Depends)"
      cat /usr/share/applications/*aige.desktop
      app=/usr/bin/paige
    else
      cp /packages/*.AppImage /tmp/Paige.AppImage
      chmod +x /tmp/Paige.AppImage
      # An emulator does not start a program with the three marker bytes of an AppImage.
      dd if=/dev/zero of=/tmp/Paige.AppImage bs=1 seek=8 count=3 conv=notrunc status=none
      (cd /tmp && ./Paige.AppImage --appimage-extract >/dev/null)
      app=/tmp/squashfs-root/AppRun
    fi
    # Without -noreset, Xvfb starts again when its last client leaves. It then refuses about 3 % of the new clients.
    export LANG=C.UTF-8 WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1 WEBKIT_DISABLE_COMPOSITING_MODE=1
    dbus-run-session bash -euc "printf test | gnome-keyring-daemon --unlock --components=secrets >/dev/null; exec \"\$@\"" _ \
      xvfb-run -s "-screen 0 1280x860x24 -noreset" node native/linux.mjs "$app" /out
  ' _ "$kind"
