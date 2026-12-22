#!/bin/sh
set -e
cd /tmp
if wgcf register --accept-tos >/dev/null 2>&1 && wgcf generate >/dev/null 2>&1; then
  cp wgcf-profile.conf /tmp/wireproxy.conf
  printf '\n[Socks5]\nBindAddress = 127.0.0.1:25344\n\n[http]\nBindAddress = 127.0.0.1:25345\n' >> /tmp/wireproxy.conf
  wireproxy -c /tmp/wireproxy.conf >/tmp/wireproxy.log 2>&1 &
  echo "WARP proxy jalan"
else
  echo "WARP gagal daftar, jalan langsung"
  unset WARP_PROXY
fi
cd /app
exec node server.js
