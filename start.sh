#!/bin/sh
set -e
cd /tmp
if wgcf register --accept-tos >/dev/null 2>&1 && wgcf generate >/dev/null 2>&1; then
  cp wgcf-profile.conf /tmp/wireproxy.conf
  printf '\n[Socks5]\nBindAddress = 127.0.0.1:25344\n\n[http]\nBindAddress = 127.0.0.1:25345\n' >> /tmp/wireproxy.conf
  wireproxy -c /tmp/wireproxy.conf >/tmp/wireproxy.log 2>&1 &
  for i in 1 2 3 4 5 6 7 8 9 10; do sleep 2; if wget -qO- -Y on -e https_proxy=http://127.0.0.1:25345 https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -q warp=on; then echo "WARP proxy jalan"; break; fi; if [ "$i" = 10 ]; then echo "WARP belum siap"; cat /tmp/wireproxy.log; fi; done
else
  echo "WARP gagal daftar, jalan langsung"
  unset WARP_PROXY
fi
cd /app
exec node server.js
