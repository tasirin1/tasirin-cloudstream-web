# Tasirin CloudStream Web

CloudStream versi web (MVP): nonton bareng dalam **room** yang tersinkron.

## Fitur

- **Halaman login awal** — isi nama, lalu buat room baru atau gabung pakai kode room.
- **Satu room = sync** — anggota room yang sama melihat video yang sama; link video,
  play/pause, dan posisi nonton tersinkron ke semua anggota (WebSocket).
- **Chat room** — ngobrol bareng anggota room, riwayat 100 pesan terakhir.
- **Katalog repository ekstensi lewat env** — server membaca `EXTENSION_REPOS`
  (alamat `repo.json` CloudStream), mengikuti `pluginLists` di dalamnya, dan
  menampilkan daftar plugin/provider-nya di halaman utama.
- **Player** — link HLS (`.m3u8`, via hls.js) dan MP4 langsung.

> Catatan jujur: plugin CloudStream adalah file Android (`.cs3`) dan tidak bisa
> dijalankan di browser. Katalog di sini menampilkan provider dari repository;
> pemutaran memakai link video langsung yang ditempel ke room.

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
