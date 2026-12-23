'use strict';

// Winbu (winbu.org) — ditiru dari WinbuProvider.kt repo AnimeX
// (HatsuneMikuUwU/AnimeX). Situs WordPress: beranda/pencarian/detail
// scrape HTML, sumber lewat POST wp-admin/admin-ajax.php
// action=player_ajax, lalu extractor pihak ketiga (Pixeldrain, Gofile,
// Blogger/googlevideo, Abyss, Filedon, Buzzheavier, StrP2P).
// Sub Indonesia, bukan dub. Domain bisa diganti env WINBU_HOST.

const HOST = (process.env.WINBU_HOST || 'https://winbu.org').replace(/\/$/, '');
let gofileGuest = null;
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36';

const SECTIONS = [
  ['ongoing', 'Ongoing'],
  ['completed', 'Completed'],
  ['movie', 'Movie Series'],
];
const SECTION_URL = {
  ongoing: '/daftar-anime-2/?status=Currently+Airing&order=update',
  completed: '/daftar-anime-2/?status=Finished+Airing&order=update',
  movie: '/daftar-anime-2/?title=&status=&type=Film&order=update',
};

function unescapeHtml(s) {
  return String(s || '')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\\u0026/g, '&').replace(/\\\//g, '/');
}
function stripTags(s) {
  return unescapeHtml(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function fixUrl(u) {
  if (!u) return '';
  u = unescapeHtml(u).trim();
  if (u.startsWith('//')) return 'https:' + u;
  if (/^https?:\/\//.test(u)) return u;
  return HOST + (u.startsWith('/') ? u : '/' + u);
}
// detailPath = path tanpa garis miring, '/' diganti '~' agar lolos
// pembersih server.js. Contoh: anime~isekai-nonbiri-nouka-2
function encodePath(url) {
  try { return new URL(url).pathname.replace(/^\/|\/$/g, '').replace(/\//g, '~'); }
  catch { return ''; }
}
function decodePath(detailPath) {
  return HOST + '/' + String(detailPath || '').replace(/~/g, '/') + '/';
}

async function fetchText(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      Referer: options.referer || HOST + '/',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`Winbu HTTP ${res.status}`);
  return res.text();
}

function parseItems(html) {
  const out = [];
  const seen = new Set();
  const re = /<a\s+href="([^"]+)"\s+class="ml-mask"(?:\s+title="([^"]*)")?[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const href = fixUrl(m[1]);
    const detailPath = encodePath(href);
    if (!detailPath || seen.has(detailPath)) continue;
    const inner = m[3];
    const judul = inner.match(/class="judul"[^>]*>([\s\S]*?)<\/div>/);
    const title = stripTags(judul ? judul[1] : (m[2] || ''));
    if (!title) continue;
    const img = inner.match(/<img[^>]+src="([^"]+)"/);
    seen.add(detailPath);
    out.push({
      id: detailPath,
      title,
      type: /\/film\//.test(href) ? 'movie' : 'series',
      poster: img ? fixUrl(img[1]) : '',
      year: '', genre: '', country: '', rating: '',
      detailPath,
    });
  }
  return out;
}

function pageUrl(base, page) {
  if (page <= 1) return HOST + base;
  const [path, query] = base.split('?');
  return `${HOST}${path.replace(/\/$/, '')}/page/${page}/${query ? '?' + query : ''}`;
}

async function home(sectionKey, page = 1) {
  const base = SECTION_URL[sectionKey] || SECTION_URL.ongoing;
  return parseItems(await fetchText(pageUrl(base, page)));
}

async function search(query, page = 1) {
  const q = encodeURIComponent(query);
  const url = page <= 1 ? `${HOST}/?s=${q}` : `${HOST}/page/${page}/?s=${q}`;
  return parseItems(await fetchText(url));
}

function parseDetail(html, detailPath) {
  const meta = (prop) => {
    const m = html.match(new RegExp(`<meta[^>]+(?:property|name)="${prop}"[^>]+content="([^"]*)"`));
    return m ? unescapeHtml(m[1]) : '';
  };
  const judul = html.match(/class="judul"[^>]*>([\s\S]*?)<\/div>/);
  const title = stripTags(judul ? judul[1] : meta('og:title').replace(/\s*-\s*Winbu.*/i, '').replace(/Nonton\s+/i, ''));
  const img = html.match(/class="mli-thumb"[^>]*src="([^"]+)"|<img[^>]+src="([^"]+)"[^>]+class="mli-thumb"/);
  const desc = html.match(/class="mli-desc"[^>]*>([\s\S]*?)<\/div>/);
  const genres = [...html.matchAll(/itemprop="genre"[^>]*>([^<]+)</g)].map((x) => stripTags(x[1]));
  const rating = html.match(/itemprop="ratingValue"[^>]*>([^<]+)</);
  const year = (title.match(/\((\d{4})\)/) || [])[1] || '';

  const episodes = [];
  const seen = new Set();
  const epRe = /<a\s+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = epRe.exec(html))) {
    const href = fixUrl(m[1]);
    if (!/episode|\/eps\//i.test(href)) continue;
    const name = stripTags(m[2]);
    const epNum = Number((name.match(/Episode\s*(\d+)/i) || href.match(/-episode-(\d+)/i) || href.match(/\/eps\/(\d+)/i) || [])[1] || 0);
    if (!epNum || seen.has(href)) continue;
    seen.add(href);
    episodes.push({ se: 1, ep: epNum, name: name || `Episode ${epNum}`, url: href });
  }
  episodes.sort((a, b) => a.ep - b.ep);

  const isMovie = /\/film\//.test(decodePath(detailPath)) || !episodes.length;
  return {
    id: detailPath,
    title,
    type: isMovie ? 'movie' : 'series',
    poster: fixUrl(img ? (img[1] || img[2]) : meta('og:image')),
    year, genre: [...new Set(genres)].join(', '), country: '',
    rating: rating ? stripTags(rating[1]) : '',
    description: stripTags(desc ? desc[1] : meta('description')),
    detailPath,
    dubs: [],
    episodes: isMovie ? [] : episodes.map(({ se, ep, name }) => ({ se, ep, name })),
    _episodeUrls: episodes,
  };
}

async function detail(detailPath) {
  const html = await fetchText(decodePath(detailPath));
  const { _episodeUrls, ...rest } = parseDetail(html, detailPath);
  return rest;
}

function qualityOf(text) {
  const n = Number((String(text || '').match(/(\d{3,4})p?/i) || [])[1] || 0);
  return [360, 480, 720, 1080, 1440, 2160].includes(n) ? n : 0;
}

async function extract(url, referer) {
  const out = [];
  const add = (u, label, quality, headers) => {
    if (u && /^https?:\/\//.test(u)) out.push({ url: u, label, quality: quality || 0, codec: 'h264', headers: headers || {} });
  };
  const media = /\.(mp4|m3u8)(\?|$)/i;
  try {
    if (media.test(url) || /googlevideo\.com|blogger\.googleusercontent/.test(url)) {
      add(url, 'Winbu', qualityOf(url), { Referer: /googlevideo/.test(url) ? 'https://youtube.googleapis.com/' : referer, 'User-Agent': UA });
      return out;
    }
    let m;
    // Host mati/terenkripsi: MEGA (enkripsi), VidHide & Kraken (404
    // terverifikasi 2026-12-23) — lewati cepat, jangan buang waktu.
    if (/mega\.nz|vidhide|krakenfiles/.test(url)) return out;
    if ((m = url.match(/pixeldrain\.(?:com|lu)\/(?:u|api\/file)\/([A-Za-z0-9]+)/))) {
      let quality = qualityOf(url);
      try {
        const info = await fetch(`https://pixeldrain.com/api/file/${m[1]}/info`, {
          headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000),
        }).then((r) => r.json());
        if (info && info.success === false) return out;
        quality = qualityOf(info && info.name) || quality;
      } catch { /* info gagal, URL unduhan tetap dicoba */ }
      add(`https://pixeldrain.com/api/file/${m[1]}?download`, 'Pixeldrain', quality,
        { Referer: `https://pixeldrain.com/u/${m[1]}`, 'User-Agent': UA });
      return out;
    }
    if ((m = url.match(/gofile\.io\/(?:d|w)\/([A-Za-z0-9]+)/))) {
      // Token lama mati (error-token); buat akun tamu dulu. Sebagian
      // konten kini premium (error-notPremium) — gagal = dilewati.
      if (!gofileGuest) {
        gofileGuest = fetch('https://api.gofile.io/accounts', {
          method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
          body: '{}', signal: AbortSignal.timeout(6000),
        }).then((r) => r.json()).then((acc) => (acc && acc.data && acc.data.token) || '')
          .catch(() => '');
      }
      const guest = await gofileGuest;
      for (const wt of ['4fd6sg89d7s6']) {
        try {
          const res = await fetch(`https://api.gofile.io/contents/${m[1]}?wt=${wt}&cache=true`, {
            headers: { 'User-Agent': UA, Referer: 'https://gofile.io/', Accept: 'application/json', ...(guest ? { Authorization: 'Bearer ' + guest } : {}) },
            signal: AbortSignal.timeout(10000),
          });
          const root = await res.json().catch(() => null);
          if (!root || root.status !== 'ok') continue;
          for (const file of Object.values((root.data && root.data.children) || {})) {
            if (file.type === 'file' && (file.link || file.directLink)) {
              add(file.link || file.directLink, 'Gofile', qualityOf(file.name),
                { Referer: 'https://gofile.io/', 'User-Agent': UA });
            }
          }
          if (out.length) return out;
        } catch { /* coba token berikutnya */ }
      }
      return out;
    }
    if (/abyssplayer\.com|abyss\.to|hydrax\.|short\.icu/.test(url)) {
      const id = (url.match(/(?:abyssplayer\.com|abyss\.to|hydrax\.[a-z]+|short\.icu)\/([A-Za-z0-9]+)/) || [])[1];
      if (id) {
        for (const base of ['https://abyss.to/api/source/', 'https://abyssplayer.com/api/source/', 'https://short.icu/']) {
          try {
            const res = await fetch(base + id, {
              method: 'POST',
              headers: { 'User-Agent': UA, Referer: url, 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
              body: new URLSearchParams({ r: referer || '', d: 'abyssplayer.com' }),
              signal: AbortSignal.timeout(10000),
            });
            const root = await res.json().catch(() => null);
            for (const item of (root && (root.data || root.sources)) || []) {
              add(item.file || item.src, 'Abyss', qualityOf(item.label || item.type),
                { Referer: url, 'User-Agent': UA });
            }
            if (out.length) return out;
          } catch { /* endpoint berikutnya */ }
        }
      }
    }
    if (/strp2p\.com/.test(url)) {
      const id = (url.match(/#([A-Za-z0-9_-]+)/) || url.match(/[?#\/]([A-Za-z0-9_-]{4,})(?:$|[?#&])/) || [])[1];
      const origin = new URL(url).origin;
      const host = new URL(url).hostname;
      if (id) {
        // Endpoint player sekarang: /api/public/resolve?file1=&host=
        try {
          const res = await fetch(`${origin}/api/public/resolve?file1=${encodeURIComponent(id)}&host=${encodeURIComponent(host)}`, {
            headers: { 'User-Agent': UA, Referer: url, 'X-Forwarded-Host': host, Accept: 'application/json' },
            signal: AbortSignal.timeout(10000),
          });
          const text = await res.text();
          for (const u of text.match(/https?:\/\/[^\s"'<>\\]+\.(?:mp4|m3u8)[^\s"'<>\\]*/gi) || []) add(u, 'P2P', qualityOf(u), { Referer: url, 'User-Agent': UA });
          if (out.length) return out;
        } catch { /* endpoint lama */ }
      }
      if (id) for (const path of ['/api/v1/video?id=', '/api/v1/download?id=']) {
        try {
          const res = await fetch(origin + path + id, { headers: { 'User-Agent': UA, Referer: url, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
          const text = await res.text();
          if (/not available/i.test(text)) continue;
          try { const j = JSON.parse(text); for (const k of ['url','stream','file','download','src']) if (/^https?:/.test(j[k]||'')) add(j[k], 'P2P', qualityOf(j[k]), { Referer: url, 'User-Agent': UA }); } catch {}
          for (const u of text.match(/https?:\/\/[^\s"'<>]+\.(?:mp4|m3u8)[^\s"'<>]*/gi) || []) add(u, 'P2P', qualityOf(u), { Referer: url, 'User-Agent': UA });
          if (out.length) return out;
        } catch {}
      }
      return out;
    }
    if (/buzzheavier\.com/.test(url)) {
      const id = (url.match(/buzzheavier\.com\/([A-Za-z0-9]+)/) || [])[1];
      const page = await fetchText(url, { referer });
      const decoded = unescapeHtml(page);
      for (const u of decoded.match(/https?:\/\/[^\s"'<>]+\.(?:mp4|m3u8)[^\s"'<>]*/gi) || []) add(u, 'Buzzheavier', qualityOf(u), { Referer: url, 'User-Agent': UA });
      for (const m of decoded.matchAll(/(?:hx-get|data-url|href)=["']([^"']*(?:download|\/dl\/|\/f\/)[^"']*)["']/gi)) {
        const href = m[1].startsWith('http') ? m[1] : 'https://buzzheavier.com' + (m[1].startsWith('/') ? m[1] : '/' + m[1]);
        add(href, 'Buzzheavier', qualityOf(page), { Referer: url, 'User-Agent': UA });
      }
      if (!out.length && id) add(`https://buzzheavier.com/download/${id}`, 'Buzzheavier', qualityOf(page), { Referer: url, 'User-Agent': UA });
      return out;
    }
    // Umum: Filedon, Blogger, iframe lain —
    // ambil halaman embed, cari URL mp4/m3u8/googlevideo di dalamnya.
    const page = await fetchText(url.replace('/view/', '/embed/'), { referer });
    const decoded = unescapeHtml(page).replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    const label = /filedon/.test(url) ? 'Filedon' : /buzzheavier/.test(url) ? 'Buzzheavier'
      : /blogger|google/.test(url) ? 'Blogger' : /strp2p/.test(url) ? 'P2P' : 'Winbu';
    for (const m of decoded.matchAll(/"(?:download_url|stream_url|url|file_url|direct_url)"\s*:\s*"([^"]+)"/g)) {
      const u = unescapeHtml(m[1]);
      if (/^https?:/.test(u) && (/\.(mp4|m3u8)/.test(u) || /r2\.cloudflare|s3/.test(u))) add(u, label, qualityOf(u) || qualityOf(page), { Referer: url, 'User-Agent': UA });
    }
    for (const u of new Set(decoded.match(/https?:\/\/[^\s"'<>\\]+\.(?:mp4|m3u8)[^\s"'<>\\]*/gi) || [])) {
      add(u, label, qualityOf(u) || qualityOf(page), { Referer: url, 'User-Agent': UA });
    }
    const itagQ = { 18: 360, 59: 480, 22: 720, 37: 1080 };
    for (const u of new Set(decoded.match(/https:\/\/[^\s"'<>\\]*(?:googlevideo\.com\/videoplayback|blogger\.googleusercontent\.com)[^\s"'<>\\]*/g) || [])) {
      const itag = (u.match(/[?&]itag=(\d+)/) || [])[1];
      add(u, 'Blogger', itagQ[itag] || 0, { Referer: 'https://youtube.googleapis.com/', 'User-Agent': UA });
    }
  } catch { /* extractor gagal = sumber ini dilewati */ }
  return out;
}

async function sources(id, detailPath, se = 0, ep = 0) {
  const detailUrl = decodePath(detailPath);
  let pageUrl = detailUrl;
  if (ep > 0) {
    const html = await fetchText(detailUrl);
    const parsed = parseDetail(html, detailPath);
    const found = parsed._episodeUrls.find((e) => e.ep === ep);
    if (found) pageUrl = found.url;
  }
  const html = await fetchText(pageUrl);
  const embeds = [];
  const options = [...html.matchAll(/class="east_player_option"[^>]*data-post="([^"]+)"[^>]*data-nume="([^"]+)"(?:[^>]*data-type="([^"]*)")?[^>]*>([\s\S]*?)<\/div>/g)];
  // Paralel: berurutan 13 server bisa >30 detik dan klien menyerah.
  await Promise.all(options.map(async ([, post, nume, type, inner]) => {
    try {
      const res = await fetchText(`${HOST}/wp-admin/admin-ajax.php`, {
        method: 'POST',
        referer: pageUrl,
        headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ action: 'player_ajax', post, nume, type: type || 'schtml' }),
      });
      const src = (res.match(/src=["']([^"']+)["']/i) || res.match(/https?:\/\/[^\s"'<>]+/i) || [])[1];
      if (src) embeds.push({ url: fixUrl(src), label: stripTags(inner) || `Server ${nume}` });
    } catch { /* server ini dilewati */ }
  }));
  if (!embeds.length) {
    for (const m of html.matchAll(/<iframe[^>]+(?:src|data-src)="([^"]+)"/g)) {
      if (!/youtube/.test(m[1])) embeds.push({ url: fixUrl(m[1]), label: 'Winbu' });
    }
  }
  // Link unduhan selalu ikut (provider aslinya begitu), bukan cuma cadangan.
  for (const m of html.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    if (/pixeldrain|gofile|filedon|buzzheavier|abyss|strp2p|blogger\.com\/video/.test(m[1]) && !embeds.some((e) => e.url === fixUrl(m[1]))) {
      embeds.push({ url: fixUrl(m[1]), label: stripTags(m[2]) || 'DL' });
    }
  }
  // Episode lama isinya Blogspot/MEGA/VidHide/Kraken (mati/terenkripsi);
  // penyelamatnya link unduhan Pixeldrain di ujung daftar. Dulu terpotong
  // slice(0,12) sesudah 13 opsi player -> 0 sumber. Urutkan yang bisa
  // diekstrak duluan, dedupe, baru potong.
  const rank = (u) => /pixeldrain/.test(u) ? 0 : /filedon/.test(u) ? 1
    : /blogger\.com\/video/.test(u) ? 2 : /strp2p|abyss|short\.icu|hydrax/.test(u) ? 3
    : /gofile/.test(u) ? 4 : /buzzheavier/.test(u) ? 5
    : /mega\.nz|vidhide|krakenfiles/.test(u) ? 9 : 6;
  const uniq = [...new Map(embeds.map((e) => [e.url, e])).values()]
    .sort((a, b) => rank(a.url) - rank(b.url));
  const out = [];
  const seen = new Set();
  const extracted = await Promise.all(uniq.slice(0, 16).map(async (embed) => ({ embed, list: await extract(embed.url, pageUrl) })));
  for (const { embed, list } of extracted) {
    for (const s of list) {
      if (seen.has(s.url)) continue;
      seen.add(s.url);
      out.push({ ...s, label: `${s.label} [${embed.label}]`.slice(0, 60) });
    }
  }
  out.sort((a, b) => b.quality - a.quality);
  return out;
}

module.exports = {
  SECTIONS, home, search, detail, sources,
  clientToken: () => '',
  _test: { parseItems, parseDetail, encodePath, decodePath, qualityOf },
};
