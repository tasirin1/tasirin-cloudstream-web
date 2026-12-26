'use strict';
const dns = require('dns');
const { Agent, fetch: undiciFetch } = require('undici');
// Daftar host privat sama lengkapnya dengan moviebox.js/custom.js:
// CGNAT, multicast/reserved, dokumentasi, IPv6 terjemahan/6to4,
// localhost/.local, dan bentuk integer tidak boleh lolos di sini.
function ipv6Groups(host) {
  let h = host;
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const hi = ((Number(v4[1]) << 8) | Number(v4[2])).toString(16);
    const lo = ((Number(v4[3]) << 8) | Number(v4[4])).toString(16);
    h = `${h.slice(0, v4.index)}${hi}:${lo}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  const groups = [...left,
    ...Array(8 - left.length - right.length).fill('0'), ...right]
    .map((x) => parseInt(x || '0', 16));
  return groups.length === 8 && groups.every((g) => Number.isFinite(g))
    ? groups : null;
}
function isPrivateAddr(hostname) {
  const host = String(hostname || '').toLowerCase()
    .replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local')) return true;
  if (host.includes(':')) {
    const g = ipv6Groups(host);
    if (!g) return true;
    const [a, b, c] = g;
    return g.slice(0, 6).every((x) => x === 0) ||
      (a === 0 && b === 0 && c === 0 && g[3] === 0 && g[4] === 0 &&
        g[5] === 0xffff) ||
      (a === 0x64 && b === 0xff9b) ||
      (a === 0x100 && b === 0 && c === 0 && g[3] === 0) ||
      (a === 0x2001 && b === 0) ||
      (a === 0x2001 && (b & 0xfff0) === 0x10) ||
      (a === 0x2001 && (b & 0xfff0) === 0x20) ||
      (a === 0x2001 && b === 0xdb8) ||
      a === 0x2002 ||
      (a & 0xfe00) === 0xfc00 ||
      (a & 0xffc0) === 0xfe80 ||
      (a & 0xff00) === 0xff00;
  }
  return /^(0\.|127\.|10\.|192\.168\.|169\.254\.|192\.0\.0\.|192\.31\.196\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^(22[4-9]\.|23\d\.|24\d\.|25[0-5]\.)/.test(host) ||
    /^(192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|198\.1[89]\.|192\.88\.99\.)/.test(host) ||
    /^\d+$/.test(host);
}
const guardedDispatcher = new Agent({ connect: { lookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const host = String(hostname || '').replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (isPrivateAddr(host)) {
    return callback(new Error('host tidak diizinkan'));
  }
  dns.lookup(host, { all: true, verbatim: true }, (err, records) => {
    if (err) return callback(err);
    if (!records.length || records.some((r) => isPrivateAddr(r.address))) return callback(new Error('host tidak diizinkan'));
    if (options && options.all) callback(null, records);
    else callback(null, records[0].address, records[0].family);
  });
} } });
// Helper bersama provider dewasa (18+): fetch terbatas host + decode.
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', hellip: '…' };
const codePoint = (n) => (Number.isFinite(n) && n > 0 && n <= 0x10ffff &&
  !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ' ');
function decodeEntities(text) {
  // Bentuk upstream aneh (objek/array) jangan jadi "[object Object]".
  if (typeof text !== 'string' && typeof text !== 'number') return '';
  return String(text || '')
    .replace(/&#(\d+);/g, (_, n) => codePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => codePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) =>
      NAMED[name.toLowerCase()] !== undefined ? NAMED[name.toLowerCase()] : m)
    .replace(/\s+/g, ' ').trim();
}
async function fetchPage(base, path, allowedHosts, label, budgetMs = 45000) {
  // Redirect manual per hop: host tujuan dicek SEBELUM request
  // dikirim, bukan sesudah diikuti (SSRF buta ke host internal).
  let current = base + path;
  const deadline = Date.now() + Math.max(1000, Math.min(45000, budgetMs));
  let res = null;
  for (let hop = 0; hop < 5; hop++) {
    const target = new URL(current);
    const host = target.hostname.toLowerCase().replace(/\.+$/, '');
    if (target.protocol !== 'https:' ||
        (target.port && target.port !== '443') ||
        !allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) {
      throw new Error(`${label} redirect ke host lain ditolak`);
    }
    res = await undiciFetch(current, { dispatcher: guardedDispatcher,
      headers: { 'user-agent': UA, 'accept-language': 'id,en;q=0.8' },
      signal: AbortSignal.timeout(Math.max(1000,
        Math.min(20000, deadline - Date.now()))), redirect: 'manual',
    });
    if (![301, 302, 303, 307, 308].includes(res.status) ||
        !res.headers.get('location')) break;
    if (res.body) res.body.cancel().catch(() => {});
    current = new URL(res.headers.get('location'), current).href;
    res = null;
  }
  if (!res) throw new Error(`${label} terlalu banyak redirect`);
  if (!res.ok) {
    if (res.body) res.body.cancel().catch(() => {});
    throw new Error(`${label} HTTP ${res.status}`);
  }
  if (!res.body) throw new Error(`${label} respons kosong`);
  const reader = res.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    if (Date.now() > deadline) {
      await reader.cancel().catch(() => {});
      throw new Error(`${label} timeout total`);
    }
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > 3 * 1024 * 1024) {
      await reader.cancel().catch(() => {});
      throw new Error(`${label} halaman terlalu besar`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}
const pageOf = (page) => Math.min(50, Math.max(1, parseInt(page, 10) || 1));
// Poster dari satu blok katalog: varian markup antar IP/region beda
// atribut lazy-nya (data-mediumthumb/data-image/data-src/srcset/src
// multi-baris, <source>, background style). Kumpulkan semua kandidat
// lalu pilih yang paling mirip thumbnail video; logo/avatar/placeholder
// ditolak supaya tidak salah ambil.
const POSTER_ATTRS = ['data-mediumthumb', 'data-image', 'data-src',
  'data-original', 'data-lazy-src', 'data-lazy', 'data-thumb',
  'data-thumb-url', 'data-poster', 'data-preview', 'data-srcset',
  'srcset', 'src', 'poster'];
// URL sumber dari JSON/JS halaman: escape \/, \u0026, &amp; dll
// harus dibuka, kalau tidak token/query sumber rusak.
function unescapeUrl(raw) {
  return String(raw || '')
    .replace(/\\u([0-9a-f]{4})/gi, (_, h) =>
      String.fromCharCode(parseInt(h, 16)))
    .replace(/\\\//g, '/').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'");
}
function posterCandidates(block) {
  const out = [];
  const push = (raw, attr) => {
    let url = unescapeUrl(String(raw || '').trim());
    if (attr.endsWith('srcset')) {
      // Ambil entri srcset terbesar. Pisah hanya pada koma yang
      // diikuti URL berikut: URL poster sendiri bisa mengandung
      // koma (CDN transform) dan dulu terpotong di koma itu.
      const parts = url.split(/,\s+(?=(?:https?:)?\/\/)/)
        .map((x) => x.trim()).filter(Boolean);
      parts.sort((a, b) => (parseFloat((b.match(/([\d.]+)[wx]$/) || [])[1]) || 0) -
        (parseFloat((a.match(/([\d.]+)[wx]$/) || [])[1]) || 0));
      url = ((parts[0] || '').split(/\s+/)[0] || '').replace(/,$/, '');
    }
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https:\/\//.test(url)) return;
    if (/logo|avatar|placeholder|blank|spinner|loading|no[-_]?thumb|thumbnail_not_available|\.svg(\?|$)/i
      .test(url)) return;
    out.push({ url, attr });
  };
  const html = String(block || '');
  // <video poster=...> juga sumber thumbnail yang sah.
  for (const tag of html.match(/<(?:img|source|video|a|div|span)[^>]*>/gi) || []) {
    for (const attr of POSTER_ATTRS) {
      const m = new RegExp(
        `(?<![-\\w])${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
        .exec(tag);
      if (m) push(m[1] || m[2] || m[3], attr);
    }
    const bg = /url\(\s*['"]?(https:\/\/[^'")]+)['"]?\s*\)/i.exec(tag);
    if (bg) push(bg[1], 'style');
  }
  return out;
}
function posterFromBlock(block) {
  const cands = posterCandidates(block);
  if (!cands.length) return '';
  const score = ({ url, attr }) => {
    let s = attr === 'style' ? 0 :
      POSTER_ATTRS.length - POSTER_ATTRS.indexOf(attr);
    if (/\/videos?\//i.test(url)) s += 20;
    if (/cdn/i.test(url)) s += 10;
    if (/\.(?:jpe?g|png|webp)(?:[/?]|$)/i.test(url)) s += 5;
    if (/thumbs?|pix|ei[-.]/i.test(url)) s += 3;
    return s;
  };
  return cands.sort((a, b) => score(b) - score(a))[0].url;
}
// Objek mediaDefinitions: JSON bisa berjarak ("format": "hls"),
// quality bisa numerik ("quality": 720) atau string, URL ter-escape.
// Kualitas/format diambil dari objek yang sama, bukan tetangganya.
function parseMediaDefinitions(html, base = '') {
  const out = [];
  const text = String(html || '');
  // Pindai tiap videoUrl dengan jendela sekitarnya: objek bersarang
  // (extra:{...}) dulu membuat regex objek datar gagal total.
  const starts = [...text.matchAll(/\{\s*"/g)]
    .filter((m) => /[[,{}]/.test(text.slice(0, m.index).trimEnd().slice(-1) || '['))
    .map((m) => m.index);
  const windows = [];
  let si = 0;
  for (const m of text.matchAll(/"videoUrl"\s*:\s*"[^"]+"/g)) {
    while (si + 1 < starts.length && starts[si + 1] <= m.index) si++;
    const cand = starts.length && starts[si] <= m.index ? starts[si] : undefined;
    const start = cand !== undefined && m.index - cand < 1000 ? cand : undefined;
    const next = starts[si + (cand === undefined ? 0 : 1)];
    windows.push(text.slice(start === undefined ? Math.max(0, m.index - 400) : start,
      Math.min(next === undefined ? text.length : next, m.index + 600)));
  }
  for (const obj of windows) {
    const fmt = (/"format"\s*:\s*"(hls|mp4)"/i.exec(obj) || [])[1];
    let url = unescapeUrl((/"videoUrl"\s*:\s*"([^"]+)"/.exec(obj) || [])[1] || '');
    if (url.startsWith('//')) url = `https:${url}`;
    else if (url.startsWith('/') && base) url = base + url;
    if (!fmt || !/^https:\/\//.test(url)) continue;
    const q = Number((/"quality"\s*:\s*"?(\d+)"?/.exec(obj) || [])[1]) || 0;
    out.push({ format: fmt.toLowerCase(), quality: q, url });
  }
  return out;
}
// Jalur sumber MindGeek/RedTube: .m3u8/.mp4 hanya di pathname yang
// berarti berkas langsung; .m3u8 di query endpoint JSON bukan
// playlist. MP4-only langsung diputar, bukan di-fetch sebagai JSON.
function mediaEndpointOf(html, base = '') {
  const entries = parseMediaDefinitions(html, base);
  const pathOf = (u) => { try { return new URL(u).pathname; } catch { return ''; } };
  const directs = entries
    .filter((e) => /\.(?:m3u8|mp4)$/i.test(pathOf(e.url)))
    .sort((a, b) => (b.quality - a.quality) ||
      ((/\.m3u8$/i.test(pathOf(b.url)) ? 1 : 0) -
       (/\.m3u8$/i.test(pathOf(a.url)) ? 1 : 0)));
  if (directs.length) {
    const best = directs[0];
    return { direct: best.url, quality: best.quality,
      ext: /\.m3u8$/i.test(pathOf(best.url)) ? 'm3u8' : 'mp4' };
  }
  const hlsEndpoint = entries.find((e) => e.format === 'hls');
  if (hlsEndpoint) return { endpoint: hlsEndpoint.url };
  const mp4Endpoint = entries.find((e) => e.format === 'mp4');
  if (mp4Endpoint) return { endpoint: mp4Endpoint.url };
  return {};
}
const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return String(s || ''); } };
// Blok katalog dibatasi: sisa halaman (footer/rekomendasi) tidak
// boleh meracuni poster/judul item terakhir.
const boundBlock = (block, max = 6000) => String(block || '').slice(0, max);
module.exports = { UA, decodeEntities, fetchPage, pageOf, posterFromBlock, isPrivateAddr,
  safeDecode, boundBlock, unescapeUrl, parseMediaDefinitions,
  mediaEndpointOf };
