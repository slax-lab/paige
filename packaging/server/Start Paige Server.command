#!/bin/bash
# Double-click this file. Sign-in codes appear in this window. Close the window to stop the server.
# Phones in the same network use the address that this window shows.
cd "$(dirname "$0")" || exit 1
data="$HOME/Library/Application Support/com.slax.paige.server"
mkdir -p "$data"
export PAIGE_DATABASE="${PAIGE_DATABASE:-$data/paige-server.db}"
export PAIGE_LISTEN="${PAIGE_LISTEN:-0.0.0.0:8787}"
echo "Paige account server / 小舒账号服务"
echo "This Mac / 本机:            http://127.0.0.1:8787"
for interface in en0 en1; do
  address=$(ipconfig getifaddr "$interface") && echo "Other devices / 其他设备:   http://$address:8787"
done
echo
exec ./paige-server
