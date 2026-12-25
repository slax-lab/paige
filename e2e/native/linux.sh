#!/bin/bash
# Installs the .deb from dist-packages/linux on a clean Ubuntu 24.04 in Docker and checks the app there.
# With the argument "appimage" it checks the AppImage. It also needs Node.js and `cargo build -p paige-server`.
set -euo pipefail
cd "$(dirname "$0")/../.."
kind=${1:-deb}
out=$PWD/test-results/native/linux-$kind
mkdir -p "$out"
rm -rf "$out/books" "$out"/server.*
node e2e/native/books.mjs "$out/books" >/dev/null

# The account server runs on this computer. A container of Docker Desktop reaches 127.0.0.1, and one on Linux the bridge.
if [ "$(uname)" = Linux ]; then address=172.17.0.1; else address=127.0.0.1; fi
PAIGE_LISTEN=$address:0 PAIGE_DATABASE="$out/server.db" target/debug/paige-server >"$out/server.log" 2>/dev/null &
server=$!
# A container does not always see new lines in a shared file, so they go to its standard input.
mkfifo "$out/server.pipe"
tail -n +1 -f "$out/server.log" >"$out/server.pipe" &
lines=$!
trap 'kill $server $lines' EXIT
until port=$(sed -n 's/^ready .*:\([0-9]*\)$/\1/p' "$out/server.log") && [ -n "$port" ]; do kill -0 $server && sleep 0.2; done

docker build -q --platform linux/amd64 --target test -t paige-linux-test packaging/linux >/dev/null
docker run --rm -i --shm-size=1g --add-host=host.docker.internal:host-gateway -v "$PWD/e2e/native:/work/native:ro" \
  -v "$PWD/dist-packages/linux:/packages:ro" -v "$out:/out" paige-linux-test bash -euc '
    if [ "$1" = deb ]; then
      apt-get update -qq </dev/null
      apt-get install -y -qq /packages/*.deb </dev/null >/tmp/install.log 2>&1 || { cat /tmp/install.log; exit 1; }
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
      xvfb-run -s "-screen 0 1280x860x24 -noreset" node native/linux.mjs "$app" /out "http://$(getent ahostsv4 host.docker.internal | awk "NR == 1 { print \$1 }"):$2"
  ' _ "$kind" "$port" <"$out/server.pipe"
