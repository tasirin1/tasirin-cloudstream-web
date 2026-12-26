#!/bin/sh
set -e
cd /tmp
# WARP sengaja MATI secara bawaan (keputusan Sayang): tanpa proxy,
# semua penonton lewat IP server yang sama, jadi URL bertanda tangan
# yang terikat IP tetap cocok buat 2 orang. WARP hanya jalan bila
# operator eksplisit mengisi WARP_PROXY ke proxy lokal container ini.
case "$WARP_PROXY" in
  http://127.0.0.1:25345|http://localhost:25345)
    # Normalisasi supaya server memakai alamat persis ini.
    WARP_PROXY=http://127.0.0.1:25345
    export WARP_PROXY
    ;;
  *)
    echo "WARP mati (sengaja, IP server sama buat semua penonton)"
    # Nilai lain (termasuk proxy eksternal operator) diteruskan apa
    # adanya ke server; wgcf/wireproxy lokal tidak dijalankan.
    cd /app
    exec node server.js
    ;;
esac
# Semua langkah dibatasi timeout supaya startup tidak menggantung;
# gagal = jalan langsung tanpa proxy.
if timeout 15 wgcf register --accept-tos >/dev/null 2>&1 && timeout 15 wgcf generate >/dev/null 2>&1; then
  cp wgcf-profile.conf /tmp/wireproxy.conf
  printf '\n[Socks5]\nBindAddress = 127.0.0.1:25344\n\n[http]\nBindAddress = 127.0.0.1:25345\n' >> /tmp/wireproxy.conf
  wireproxy -c /tmp/wireproxy.conf >/tmp/wireproxy.log 2>&1 &
  WARP_PID=$!
  WARP_OK=0
  for i in $(seq 1 20); do
    sleep 2
    if wget -qO- -T 3 -Y on -e https_proxy=http://127.0.0.1:25345 https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -q warp=on; then
      WARP_OK=1
      break
    fi
  done
  if [ "$WARP_OK" = 1 ]; then
    echo "WARP proxy jalan (opt-in operator)"
  else
    echo "WARP belum siap, jalan langsung"
    # Log wireproxy dibatasi: jangan cetak utuh (bisa memuat data koneksi).
    tail -n 20 /tmp/wireproxy.log 2>/dev/null | cut -c1-200 || true
    kill "$WARP_PID" 2>/dev/null || true
    unset WARP_PROXY
  fi
else
  echo "WARP gagal daftar, jalan langsung"
  unset WARP_PROXY
fi
cd /app
exec node server.js
