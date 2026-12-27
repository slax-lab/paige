#!/bin/bash
# Installs paige-host from dist-packages/linux on a clean Ubuntu 24.04 with systemd in Docker, and restarts this computer.
# It checks that the service starts without a login and after a crash. It needs no account server.
# systemd does not work in an emulator, so a Mac with an Apple chip needs a program for Linux arm64 as the argument.
set -euo pipefail
cd "$(dirname "$0")/../.."
program() { if [ -n "$1" ]; then cat "$1"; else tar -xzOf dist-packages/linux/paige-host_*.tar.gz paige-host; fi; }
docker build -q --target host -t paige-linux-host packaging/linux >/dev/null
box=$(docker run -d --privileged --cgroupns=private paige-linux-host)
trap 'docker rm -f "$box" >/dev/null' EXIT

fail() { echo "FAILED: $1"; docker exec "$box" journalctl --no-pager -n 40 || true; exit 1; }
# As the user, with the variables that a login over SSH sets.
user() { docker exec -u reader -e HOME=/home/reader -e USER=reader -e XDG_RUNTIME_DIR=/run/user/1500 "$box" "$@"; }
host() { user /home/reader/paige-host "$@"; }
pid() { user systemctl --user show paige-host --property MainPID --value; }
until_true() { for _ in $(seq 30); do if "$@" >/dev/null 2>&1; then return; fi; sleep 1; done; fail "$*"; }
runs() { [[ "$(host status)" == "Service: running"* ]]; }

until_true docker exec "$box" systemctl show --property Version
program "${1:-}" | docker exec -i -u reader "$box" sh -c 'cat >/home/reader/paige-host && chmod +x /home/reader/paige-host'
until_true docker exec "$box" systemctl start user@1500
until_true user systemctl --user is-active default.target
host install
until_true runs
[ "$(user stat -c %a /home/reader/.local/share/paige-host)" = 700 ] || fail "only the user can open the data"
echo "ok the service runs after the installation"

old=$(pid)
user kill -9 "$old"
changed() { [ "$(pid)" != 0 ] && [ "$(pid)" != "$old" ]; }
until_true changed
until_true runs
echo "ok the service comes back after a crash"

docker exec "$box" loginctl enable-linger reader
docker restart "$box" >/dev/null
until_true runs
[ -z "$(docker exec "$box" loginctl list-sessions --no-legend | grep -v manager || true)" ] || fail "nobody is logged in"
echo "ok the service starts with the computer, without a login"

host uninstall
if runs; then fail "the service is gone"; fi
user test -d /home/reader/.local/share/paige-host || fail "the data stays"
echo "ok the service can be removed, and the data stays"
