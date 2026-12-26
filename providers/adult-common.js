'use strict';
// Helper bersama provider dewasa (18+): fetch terbatas host + decode.
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', hellip: '…' };
function decodeEntities(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) || 32))
    .replace(/&#x([0-9a-f]+);/gi,
      (_, n) => String.fromCodePoint(parseInt(n, 16) || 32))
    .replace(/&([a-z]+);/gi, (m, name) =>
      NAMED[name.toLowerCase()] !== undefined ? NAMED[name.toLowerCase()] : m)
    .replace(/\s+/g, ' ').trim();
}
async function fetchPage(base, path, allowedHosts, label) {
  const res = await fetch(base + path, {
    headers: { 'user-agent': UA, 'accept-language': 'id,en;q=0.8' },
    signal: AbortSignal.timeout(20000), redirect: 'follow',
  });
  const host = new URL(res.url).hostname;
  // Subdomain bahasa situs yang sama (mis. id.redtube.com) boleh.
  if (!allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) {
    if (res.body) res.body.cancel().catch(() => {});
    throw new Error(`${label} redirect ke host lain ditolak`);
  }
  if (!res.ok) throw new Error(`${label} HTTP ${res.status}`);
  const reader = res.body.getReader();
  const chunks = []; let total = 0;
  for (;;) {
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
function posterCandidates(block) {
  const out = [];
  const push = (raw, attr) => {
    let url = String(raw || '').trim().replace(/&amp;/g, '&')
      .replace(/\\\//g, '/');
    if (attr.endsWith('srcset')) {
      // Ambil entri srcset terbesar (descriptor w/x terakhir).
      const parts = url.split(',').map((s) => s.trim()).filter(Boolean);
      parts.sort((a, b) => (parseFloat((b.match(/([\d.]+)[wx]$/) || [])[1]) || 0) -
        (parseFloat((a.match(/([\d.]+)[wx]$/) || [])[1]) || 0));
      url = (parts[0] || '').split(/\s+/)[0] || '';
    }
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https:\/\//.test(url)) return;
    if (/logo|avatar|placeholder|blank|spinner|loading|no[-_]?thumb|thumbnail_not_available|\.svg(\?|$)/i
      .test(url)) return;
    out.push({ url, attr });
  };
  const html = String(block || '');
  for (const tag of html.match(/<(?:img|source|a|div|span)[^>]*>/gi) || []) {
    for (const attr of POSTER_ATTRS) {
      const m = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
        .exec(tag);
      if (m) push(m[1] || m[2], attr);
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
    let s = POSTER_ATTRS.length - POSTER_ATTRS.indexOf(attr);
    if (/\/videos?\//i.test(url)) s += 20;
    if (/cdn/i.test(url)) s += 10;
    if (/\.(?:jpe?g|png|webp)(?:[/?]|$)/i.test(url)) s += 5;
    if (/thumbs?|pix|ei[-.]/i.test(url)) s += 3;
    return s;
  };
  return cands.sort((a, b) => score(b) - score(a))[0].url;
}
module.exports = { UA, decodeEntities, fetchPage, pageOf, posterFromBlock };
