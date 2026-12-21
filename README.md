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
- **Menu film** — kategori Trending, Hollywood, Horor Indonesia, Anime, Kartun,
  dan genre lain; **pencarian film/series**; detail + daftar episode.
- **Putar langsung tanpa tempel link** — sumber diambil dari API web MovieBox
  langsung oleh browser pengguna (URL CDN bertanda tangan terikat IP peminta,
  server datacenter ditolak CDN), dub Indonesia di urutan paling atas.
  Anggota room lain mengambil sumbernya sendiri dengan label yang sama,
  jadi tetap sinkron.
- **Player** — MP4/HLS dari sumber film, atau link HLS/MP4 yang ditempel manual.

> Catatan jujur: plugin CloudStream adalah file Android (`.cs3`) dan tidak bisa
> dijalankan di browser. Menu film memakai API web MovieBox (provider bawaan);
> katalog repository tetap menampilkan provider dari env.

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
