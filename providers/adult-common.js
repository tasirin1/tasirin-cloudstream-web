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
module.exports = { UA, decodeEntities, fetchPage, pageOf };
