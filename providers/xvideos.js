'use strict';

// Provider XVideos (18+): katalog/pencarian/detail/sumber putar dari
// xvideos.com. Selalu dewasa: provider.adult = true, server menolak
// rute provider ini tanpa adult=1 dan klien hanya menampilkannya di
// Mode 18+, jadi tidak tercampur katalog umum tanpa penanda.
// detailPath = "<eid>~<slug>" (tanpa garis miring, lolos sanitasi rute).
const BASE = 'https://www.xvideos.com';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';

// [key, label, path dasar] — slug tag terverifikasi keluar item
// 2026-12-26 (24-27 item per kategori dari xvideos.com/tags/<slug>).
// Kategori pertama = default saat pertama buka XVideos (kategori
// tersimpan pengguna tetap menang di klien): /best adalah tangga
// "Best of <bulan lalu>" xvideos.com, paling banyak ditonton dunia
// bulan itu (terverifikasi 2026-12-26: redirect /best/2026-11,
// 27 item, halaman 2 /best/2026-11/1 item berbeda).
const SECTIONS = [
  ['trending', '🔞 Trending Dunia 18+', '/best'],
  ['terbaru', '🔞 Terbaru 18+', null],
  ['indonesia', '🔞 Indonesia 18+', '/lang/indonesia'],
  ['asian', '🔞 Asian 18+', '/c/Asian_Woman-32'],
  ['amateur', '🔞 Amateur 18+', '/c/Amateur-65'],
  ['milf', '🔞 MILF 18+', '/tags/milf'],
  ['teen', '🔞 Teen 18+', '/tags/teen'],
  ['big-tits', '🔞 Big Tits 18+', '/tags/big-tits'],
  ['anal', '🔞 Anal 18+', '/tags/anal'],
  ['lesbian', '🔞 Lesbian 18+', '/tags/lesbian'],
  ['latina', '🔞 Latina 18+', '/tags/latina'],
  ['japanese', '🔞 Japanese 18+', '/tags/japanese'],
  ['korean', '🔞 Korean 18+', '/tags/korean'],
  ['indian', '🔞 Indian 18+', '/tags/indian'],
  ['thai', '🔞 Thai 18+', '/tags/thai'],
  ['chinese', '🔞 Chinese 18+', '/tags/chinese'],
  ['threesome', '🔞 Threesome 18+', '/tags/threesome'],
  ['pov', '🔞 POV 18+', '/tags/pov'],
  ['creampie', '🔞 Creampie 18+', '/tags/creampie'],
  ['blowjob', '🔞 Blowjob 18+', '/tags/blowjob'],
  ['hardcore', '🔞 Hardcore 18+', '/tags/hardcore'],
  ['ebony', '🔞 Ebony 18+', '/tags/ebony'],
  ['mature', '🔞 Mature 18+', '/tags/mature'],
  ['bbw', '🔞 BBW 18+', '/tags/bbw'],
  ['fetish', '🔞 Fetish 18+', '/tags/fetish'],
  ['massage', '🔞 Massage 18+', '/tags/massage'],
  ['public', '🔞 Public 18+', '/tags/public'],
  ['homemade', '🔞 Homemade 18+', '/tags/homemade'],
  ['cosplay', '🔞 Cosplay 18+', '/tags/cosplay'],
];

function sectionPath(key, page, now = new Date()) {
  const p = Math.min(50, Math.max(1, parseInt(page, 10) || 1));
  const found = SECTIONS.find(([k]) => k === key);
  // Trending (dan key tak dikenal, jatuh ke default): halaman 1
  // /best biar xvideos sendiri yang redirect ke bulan tangga
  // terakhir; halaman berikut butuh segmen bulan itu (/best/1
  // cuma redirect balik halaman 1), jadi hitung bulan lalu.
  if (!found || found[0] === 'trending') {
    if (p === 1) return '/best';
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    return `/best/${ym}/${p - 1}`;
  }
  if (!found[2]) return p === 1 ? '/' : `/new/${p - 1}`;
  return p === 1 ? found[2] : `${found[2]}/${p - 1}`;
}

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', hellip: '…', iexcl: '¡', iquest: '¿', comma: ',',
  period: '.', colon: ':', semi: ';', excl: '!', quest: '?' };
function decodeEntities(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) || 32))
    .replace(/&#x([0-9a-f]+);/gi,
      (_, n) => String.fromCodePoint(parseInt(n, 16) || 32))
    .replace(/&([a-z]+);/gi, (m, name) =>
      NAMED[name.toLowerCase()] !== undefined ? NAMED[name.toLowerCase()] : m)
    .replace(/\s+/g, ' ').trim();
}

async function fetchPage(path) {
  const res = await fetch(BASE + path, {
    headers: { 'user-agent': UA, 'accept-language': 'id,en;q=0.8' },
    signal: AbortSignal.timeout(20000),
    redirect: 'follow',
  });
  // Redirect hanya boleh tetap di xvideos.com.
  const host = new URL(res.url).hostname;
  if (host !== 'www.xvideos.com' && host !== 'xvideos.com') {
    if (res.body) res.body.cancel().catch(() => {});
    throw new Error('xvideos redirect ke host lain ditolak');
  }
  if (!res.ok) throw new Error(`xvideos HTTP ${res.status}`);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > 3 * 1024 * 1024) {
      await reader.cancel().catch(() => {});
      throw new Error('xvideos halaman terlalu besar');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseList(html) {
  const items = [];
  const seen = new Set();
  const blocks = String(html || '').split('thumb-block');
  for (const block of blocks.slice(1)) {
    const link = /href="\/video\.([a-z0-9]+)\/(?:\d+\/0\/)?([^"]+)"/i
      .exec(block);
    if (!link) continue;
    const eid = link[1];
    if (seen.has(eid)) continue;
    const slug = decodeURIComponent(link[2]).replace(/[^A-Za-z0-9._~-]/g, '')
      .slice(0, 150) || 'video';
    const titleMatch = /<p class="title"><a[^>]*title="([^"]*)"/i.exec(block) ||
      /<p class="title"><a[^>]*>([^<]*)/i.exec(block);
    const title = decodeEntities(titleMatch ? titleMatch[1] : slug);
    if (!title) continue;
    const posterMatch = /data-src="(https:\/\/[^"]+)"/i.exec(block);
    const durationMatch = /<span class="duration">([^<]+)<\/span>/i.exec(block);
    seen.add(eid);
    items.push({
      id: eid,
      title,
      poster: posterMatch ? posterMatch[1].replace(/&amp;/g, '&') : '',
      year: durationMatch ? decodeEntities(durationMatch[1]) : '',
      type: 'movie',
      rating: '',
      adult: true,
      provider: 'xvideos',
      detailPath: `${eid}~${slug}`,
    });
    if (items.length >= 60) break;
  }
  return items;
}

function parseDetail(html, detailPath) {
  const eid = String(detailPath || '').split('~')[0];
  const title = decodeEntities(
    (/html5player\.setVideoTitle\('([^']*)'\)/.exec(html) || [])[1] ||
    (/property="og:title" content="([^"]*)"/.exec(html) || [])[1] || eid);
  const poster = ((/html5player\.setThumbUrl\('([^']*)'\)/.exec(html) || [])[1] ||
    (/property="og:image" content="([^"]*)"/.exec(html) || [])[1] || '')
    .replace(/&amp;/g, '&');
  const desc = decodeEntities(
    (/name="description" content="([^"]*)"/.exec(html) || [])[1] || '');
  return {
    id: eid, title, poster, year: '', type: 'movie', rating: '',
    description: desc, genre: '🔞 18+', country: '',
    adult: true, provider: 'xvideos', detailPath,
    episodes: [{ se: 0, ep: 1, name: 'Putar 🔞' }],
  };
}

function parseSources(html) {
  const pick = (name) => {
    const m = new RegExp(`html5player\\.${name}\\('([^']*)'\\)`).exec(html);
    return m ? m[1].replace(/&amp;/g, '&') : '';
  };
  const headers = { Referer: `${BASE}/`, 'User-Agent': UA };
  const sources = [];
  const hls = pick('setVideoHLS');
  if (/^https:\/\//.test(hls)) {
    sources.push({ label: 'XVideos HLS 🔞', quality: 720, codec: '',
      url: hls, headers, via: 'xvideos' });
  }
  const high = pick('setVideoUrlHigh');
  const low = pick('setVideoUrlLow');
  if (/^https:\/\//.test(high)) {
    sources.push({ label: 'XVideos MP4 🔞', quality: 480, codec: '',
      url: high, headers, via: 'xvideos' });
  }
  if (/^https:\/\//.test(low) && low !== high) {
    sources.push({ label: 'XVideos MP4 rendah 🔞', quality: 240, codec: '',
      url: low, headers, via: 'xvideos' });
  }
  return sources;
}

function detailUrl(detailPath) {
  const [eid, slug] = String(detailPath || '').split('~');
  if (!/^[a-z0-9]+$/i.test(eid || '')) throw new Error('detailPath tidak valid');
  const safeSlug = String(slug || 'video').replace(/[^A-Za-z0-9._~-]/g, '')
    .slice(0, 150) || 'video';
  return `/video.${eid}/${safeSlug}`;
}

module.exports = {
  id: 'xvideos',
  name: '🔞 XVideos 18+',
  lang: 'en',
  types: ['Movie'],
  adult: true,
  sections: async () => SECTIONS.map(([key, name]) => ({ key, name })),
  home: async (section, page) => parseList(
    await fetchPage(sectionPath(section, page))),
  search: async (query, page) => {
    const p = Math.min(50, Math.max(1, parseInt(page, 10) || 1));
    const q = encodeURIComponent(String(query || '').slice(0, 100));
    return parseList(await fetchPage(
      p === 1 ? `/?k=${q}` : `/?k=${q}&p=${p - 1}`));
  },
  detail: async (detailPath) => parseDetail(
    await fetchPage(detailUrl(detailPath)), detailPath),
  loadLinks: async (id, detailPath) => ({
    sources: parseSources(await fetchPage(detailUrl(detailPath || id))),
    captions: [],
  }),
  _parseList: parseList,
  _parseDetail: parseDetail,
  _parseSources: parseSources,
  _sectionPath: sectionPath,
};
