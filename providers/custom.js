'use strict';

// Provider custom lewat env Koyeb: CUSTOM_PROVIDER_URL menunjuk API JSON
// sederhana (format di README), CUSTOM_PROVIDER_NAME nama tampilannya.
// Kosong = tidak terdaftar. Ini cara menambah sumber tanpa ubah kode.
// Keamanan: https wajib, redirect hanya ke host publik https, respons
// JSON dibatasi 2 MB supaya upstream nakal tidak menguras memori.
const dns = require('dns').promises;
const base = String(process.env.CUSTOM_PROVIDER_URL || '').replace(/\/+$/, '');

function isPrivateHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  return host === 'localhost' || host.endsWith('.localhost') ||
    host.endsWith('.local') || host === '::1' || host === '::' ||
    host.startsWith('fe80:') || /^f[cd][0-9a-f]{2}:/.test(host) ||
    host.startsWith('::ffff:') || host.startsWith('64:ff9b:') ||
    /^(0\.|127\.|10\.|192\.168\.|169\.254\.|192\.0\.0\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^\d+$/.test(host);
}

async function assertPublicHttps(url) {
  const target = new URL(url);
  if (target.protocol !== 'https:') throw new Error('provider custom wajib https');
  if (target.port && target.port !== '443') {
    throw new Error('provider custom port tidak diizinkan');
  }
  if (isPrivateHost(target.hostname)) throw new Error('host tidak diizinkan');
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (/^[\d.]+$/.test(host) || host.includes(':')) return;
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some((r) => isPrivateHost(r.address))) {
    throw new Error('host tidak diizinkan');
  }
}

async function getJson(path) {
  let current = base + path;
  for (let hop = 0; hop < 4; hop++) {
    await assertPublicHttps(current);
    const res = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    });
    if ([301, 302, 303, 307, 308].includes(res.status) &&
        res.headers.get('location')) {
      if (res.body) res.body.cancel().catch(() => {});
      current = new URL(res.headers.get('location'), current).href;
      continue;
    }
    if (!res.ok) throw new Error(`provider custom HTTP ${res.status}`);
    if (!res.body) throw new Error('provider custom respons kosong');
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 2 * 1024 * 1024) {
        await reader.cancel().catch(() => {});
        throw new Error('provider custom JSON terlalu besar');
      }
      chunks.push(Buffer.from(value));
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!data || typeof data !== 'object') {
      throw new Error('provider custom JSON tidak valid');
    }
    return data;
  }
  throw new Error('provider custom terlalu banyak redirect');
}

const asArray = (value) => (Array.isArray(value) ? value : []);

if (base && !/^https:\/\//i.test(base)) {
  console.log('[log] CUSTOM_PROVIDER_URL bukan https, provider custom dimatikan');
}

module.exports = !/^https:\/\//i.test(base) ? null : {
  id: 'custom',
  name: String(process.env.CUSTOM_PROVIDER_NAME || 'Custom').slice(0, 40),
  lang: 'id',
  types: ['Movie', 'TvSeries'],
  sections: async () => asArray((await getJson('/sections')).sections),
  home: async (section, page) =>
    asArray((await getJson(`/home?section=${encodeURIComponent(section)}&page=${page}`)).items),
  search: async (query, page) =>
    asArray((await getJson(`/search?q=${encodeURIComponent(query)}&page=${page}`)).items),
  detail: async (detailPath) => {
    const data = await getJson(`/detail?detailPath=${encodeURIComponent(detailPath)}`);
    if (Array.isArray(data)) throw new Error('provider custom detail tidak valid');
    return data;
  },
  loadLinks: async (id, detailPath, se, ep) => {
    const data = await getJson(
      `/sources?id=${encodeURIComponent(id)}&detailPath=${encodeURIComponent(detailPath)}&se=${se}&ep=${ep}`);
    return { sources: asArray(data.sources), captions: asArray(data.captions) };
  },
};
