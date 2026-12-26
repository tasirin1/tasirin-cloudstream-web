#!/bin/sh
set -e
cd /tmp
# WARP opsional: semua langkah dibatasi timeout supaya startup tidak
# menggantung; gagal = jalan langsung tanpa proxy.
if timeout 15 wgcf register --accept-tos >/dev/null 2>&1 && timeout 15 wgcf generate >/dev/null 2>&1; then
  cp wgcf-profile.conf /tmp/wireproxy.conf
  printf '\n[Socks5]\nBindAddress = 127.0.0.1:25344\n\n[http]\nBindAddress = 127.0.0.1:25345\n' >> /tmp/wireproxy.conf
  wireproxy -c /tmp/wireproxy.conf >/tmp/wireproxy.log 2>&1 &
  WARP_PID=$!
  WARP_OK=0
  for i in 1 2 3 4 5; do
    sleep 2
    if wget -qO- -T 3 -Y on -e https_proxy=http://127.0.0.1:25345 https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -q warp=on; then
      WARP_OK=1
      break
    fi
  done
  if [ "$WARP_OK" = 1 ]; then
    echo "WARP proxy jalan"
    # Hanya isi bila operator belum mengisi proxy sendiri.
    if [ -z "$WARP_PROXY" ]; then
      WARP_PROXY=http://127.0.0.1:25345
      export WARP_PROXY
    fi
  else
    echo "WARP belum siap, jalan langsung"
    cat /tmp/wireproxy.log || true
    kill "$WARP_PID" 2>/dev/null || true
    # Proxy lokal yang mati jangan dipakai; proxy eksternal operator tetap.
    case "$WARP_PROXY" in
      *127.0.0.1:25345*|*localhost:25345*) unset WARP_PROXY ;;
    esac
  fi
else
  echo "WARP gagal daftar, jalan langsung"
  case "$WARP_PROXY" in
    *127.0.0.1:25345*|*localhost:25345*) unset WARP_PROXY ;;
  esac
fi
cd /app
exec node server.js
