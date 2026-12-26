# Tasirin CloudStream Web

CloudStream versi web (MVP): nonton bareng dalam **room** yang tersinkron.

## Fitur

- **Halaman login awal** — isi nama, lalu buat room baru atau gabung pakai kode room.
- **Satu room = sync** — anggota room yang sama melihat video yang sama; link video,
  play/pause, dan posisi nonton tersinkron ke semua anggota (WebSocket).
- **Chat room** — ngobrol bareng anggota room, riwayat 100 pesan terakhir.
- **Katalog repository ekstensi lewat env** — server membaca `EXTENSION_REPOS`
  (alamat `repo.json` CloudStream) dan mengikuti `pluginLists` di dalamnya;
  daftarnya tersedia lewat endpoint `/api/catalog` (belum ditampilkan di UI).
- **Menu film** — kategori Trending, Hollywood, Horor Indonesia, Anime, Kartun,
  dan genre lain; **pencarian film/series**; detail + daftar episode.
- **Semua lewat proksi server** — video, poster, dan subtitle diputar
  lewat proksi server, jadi CDN melihat IP server yang sama buat host
  dan penonton (WARP mati secara bawaan demi itu). Tidak ada pilihan
  mode langsung. Server juga wasit room/chat/anchor: hanya host yang
  menggerakkan play/pause/seek + heartbeat anchor, offset jam diukur
  ping/pong, drift penonton dikoreksi halus (playbackRate) atau seek.
- **Player buatan sendiri** — kontrol overlay ala YouTube (play/pause,
  episode sebelum/berikutnya, seek, CC, chat lewat/danmaku, layar
  penuh); mesin decode tetap browser + hls.js/dash.js lokal.

> Catatan jujur: plugin CloudStream adalah file Android (`.cs3`) dan tidak bisa
> dijalankan di browser. Menu film memakai API web MovieBox (provider bawaan);
> katalog repository tetap menampilkan provider dari env.

## Arsitektur provider

Meniru CloudStream: tiap sumber adalah **provider** dengan antarmuka sama
(`sections/home/search/detail/loadLinks`), terdaftar di `providers/index.js`
(server) dan `public/provider-registry.js` (browser). Rute API-nya
`/api/providers` dan `/api/provider/<id>/...`; `/api/movie/*` tetap alias
provider bawaan. Menambah sumber baru = buat `providers/<nama>.js` +
provider klien bila sumbernya harus diambil dari browser pengguna, lalu
daftarkan. Provider bawaan: MovieBox dan XVideos 🔞 18+ (`providers/xvideos.js`, hanya tampil di Mode 18+ dan rute servernya menolak tanpa `adult=1`). MovieBox (`providers/moviebox.js` +
`public/moviebox-client.js`; subtitle `extCaptions` dibawa jalur klien
browser, jalur fallback server tidak membawa subtitle).

### Provider custom lewat env Koyeb

Tanpa ubah kode, sumber kedua bisa ditambah dari env:

```text
CUSTOM_PROVIDER_NAME=Sumberku
CUSTOM_PROVIDER_URL=https://api.contoh.example
```

API itu wajib menyediakan JSON: `GET /sections` → `{sections:[{key,name}]}`,
`GET /home?section=&page=` dan `GET /search?q=&page=` →
`{items:[{id,title,poster,year,type,rating,detailPath}]}`,
`GET /detail?detailPath=` →
`{id,title,poster,year,rating,description,type,detailPath,episodes:[{se,ep,name}]}`,
`GET /sources?id=&detailPath=&se=&ep=` →
`{sources:[{label,quality,codec,url,headers}],captions:[{lang,url}]}`.
Host CDN yang boleh diproksi server dibatasi daftar putih
(`hakunaymatata.com`, `aoneroom.com`, `inmoviebox.com`, host
`CUSTOM_PROVIDER_URL`); tambah lewat env `PROXY_ALLOWED_HOSTS`
(pisah koma, akhiran domain) bila CDN sumber custom berbeda.
`CUSTOM_PROVIDER_URL` wajib `https://` port 443 (redirect hanya ke domain
yang sama, host privat/DNS-rebinding ditolak, respons JSON maks 2 MB,
output provider divalidasi dan dibatasi di server). **Jangan** isi `PROXY_ALLOWED_HOSTS=*` kecuali
sadar risikonya: itu membuka proksi server ke semua host publik bagi
siapa pun yang bisa gabung room.
Sesudah env diisi dan redeploy, provider muncul di pemilih **Sumber**
di aplikasi. `EXTENSION_REPOS` tetap hanya katalog plugin, bukan sumber putar.

## Menjalankan lokal

```bash
npm install
npm start          # http://localhost:8080
npm test
```

## Environment variables

| Env | Isi | Bawaan |
| --- | --- | --- |
| `PORT` | Port server | `8080` |
| `EXTENSION_REPOS` | Alamat `repo.json` ekstensi, pisahkan koma/baris baru | repo MovieBox Tasirin |
| `CUSTOM_PROVIDER_URL` / `CUSTOM_PROVIDER_NAME` | API JSON provider custom (wajib https) / nama tampilannya | kosong |
| `PROXY_ALLOWED_HOSTS` | Host CDN tambahan yang boleh diproksi (pisah koma); `*` = semua host publik, sangat tidak disarankan | kosong |
| `WARP_PROXY` | Kosong = WARP mati sengaja (semua penonton lewat IP server yang sama); isi `http://127.0.0.1:25345` untuk menghidupkan WARP container | kosong (mati) |
| `HEALTHZ_TOKEN` | Token header `x-healthz-token` untuk log penuh `/healthz` | kosong (log penuh mati) |
| `LOG_STREAM` | `1` = catat akhir tiap stream ke log | kosong |

Contoh menambah repository lain:

```bash
EXTENSION_REPOS="https://raw.githubusercontent.com/tasirin1/moviebox-tasirin/main/repo.json,https://contoh.example/repo.json"
```

## Deploy ke Koyeb

1. Create App → GitHub → repo ini, builder **Dockerfile**.
2. Port `8080` (Koyeb mengisi `PORT` sendiri).
3. Isi env `EXTENSION_REPOS` bila mau repository selain bawaan.
4. Deploy — alamat `*.koyeb.app` langsung bisa dibuka, buat room, salin undangan.

Room dan chat disimpan di memori server (hilang saat server restart/deploy ulang).
