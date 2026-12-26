'use strict';
// Helper bersama provider dewasa (18+): fetch terbatas host + decode.
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', hellip: '…' };
const codePoint = (n) => (Number.isFinite(n) && n > 0 && n <= 0x10ffff &&
  !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ' ');
function decodeEntities(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_, n) => codePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => codePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) =>
      NAMED[name.toLowerCase()] !== undefined ? NAMED[name.toLowerCase()] : m)
    .replace(/\s+/g, ' ').trim();
}
async function fetchPage(base, path, allowedHosts, label) {
  // Redirect manual per hop: host tujuan dicek SEBELUM request
  // dikirim, bukan sesudah diikuti (SSRF buta ke host internal).
  let current = base + path;
  const deadline = Date.now() + 45000;
  let res = null;
  for (let hop = 0; hop < 5; hop++) {
    const target = new URL(current);
    const host = target.hostname;
    if (target.protocol !== 'https:' ||
        (target.port && target.port !== '443') ||
        !allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) {
      throw new Error(`${label} redirect ke host lain ditolak`);
    }
    res = await fetch(current, {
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
const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return String(s || ''); } };
// Blok katalog dibatasi: sisa halaman (footer/rekomendasi) tidak
// boleh meracuni poster/judul item terakhir.
const boundBlock = (block, max = 6000) => String(block || '').slice(0, max);
module.exports = { UA, decodeEntities, fetchPage, pageOf, posterFromBlock,
  safeDecode, boundBlock };
