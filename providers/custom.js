'use strict';

// Provider custom lewat env Koyeb: CUSTOM_PROVIDER_URL menunjuk API JSON
// sederhana (format di README), CUSTOM_PROVIDER_NAME nama tampilannya.
// Kosong = tidak terdaftar. Ini cara menambah sumber tanpa ubah kode.
// Keamanan: https wajib, redirect hanya ke host publik https, respons
// JSON dibatasi 2 MB supaya upstream nakal tidak menguras memori.
const dns = require('dns');
const { Agent, fetch: undiciFetch } = require('undici');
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
  const records = await dns.promises.lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some((r) => isPrivateHost(r.address))) {
    throw new Error('host tidak diizinkan');
  }
}

function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const host = String(hostname).replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isPrivateHost(host)) { callback(new Error('host tidak diizinkan')); return; }
  dns.lookup(host, { all: true, verbatim: true }, (err, records) => {
    if (err) { callback(err); return; }
    if (!records.length || records.some((r) => isPrivateHost(r.address))) {
      callback(new Error('host tidak diizinkan')); return;
    }
    if (options && options.all) callback(null, records);
    else callback(null, records[0].address, records[0].family);
  });
}
const guardedDispatcher = new Agent({ connect: { lookup: guardedLookup } });
const SECOND_LEVEL_SUFFIXES = new Set(['co.id', 'or.id', 'ac.id', 'sch.id',
  'go.id', 'co.uk', 'org.uk', 'com.au', 'net.au', 'com.br', 'co.jp',
  'co.kr', 'com.cn', 'com.tw', 'com.sg', 'com.my', 'co.in', 'github.io']);
function registrableDomain(hostname) {
  const parts = String(hostname || '').toLowerCase().replace(/\.+$/, '')
    .split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  return SECOND_LEVEL_SUFFIXES.has(parts.slice(-2).join('.'))
    ? parts.slice(-3).join('.') : parts.slice(-2).join('.');
}
let baseUrl = null;
try {
  const parsed = new URL(base);
  if (parsed.protocol === 'https:' && !parsed.username && !parsed.password &&
      (!parsed.port || parsed.port === '443') &&
      !isPrivateHost(parsed.hostname)) baseUrl = parsed;
} catch { baseUrl = null; }

async function getJson(path) {
  let current = base + path;
  for (let hop = 0; hop < 4; hop++) {
    await assertPublicHttps(current);
    const res = await undiciFetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      dispatcher: guardedDispatcher,
    });
    if ([301, 302, 303, 307, 308].includes(res.status) &&
        res.headers.get('location')) {
      const next = new URL(res.headers.get('location'), current);
      // Redirect hanya ke domain yang sama dengan provider asal.
      if (registrableDomain(next.hostname) !==
          registrableDomain(baseUrl.hostname)) {
        if (res.body) res.body.cancel().catch(() => {});
        throw new Error('provider custom redirect ke domain lain ditolak');
      }
      if (res.body) res.body.cancel().catch(() => {});
      current = next.href;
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
const str = (value, max = 300) => String(value == null ? '' : value).slice(0, max);
const num = (value, max = 100000) =>
  Math.min(max, Math.max(0, parseInt(value, 10) || 0));
function cleanItem(item) {
  if (!item || typeof item !== 'object') return null;
  const title = str(item.title || item.name, 200).trim();
  if (!title) return null;
  return {
    id: str(item.id, 80), title,
    poster: /^https?:\/\//i.test(item.poster || '') ? str(item.poster, 2000) : '',
    year: str(item.year, 10),
    type: item.type === 'series' ? 'series' : 'movie',
    rating: str(item.rating, 10),
    detailPath: str(item.detailPath || item.id, 200),
  };
}
const cleanItems = (value) => asArray(value).slice(0, 60)
  .map(cleanItem).filter(Boolean);
function cleanHeaders(headers) {
  const out = {};
  for (const [name, value] of
    Object.entries(headers && typeof headers === 'object' ? headers : {})
      .slice(0, 12)) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
    if (/^(host|content-length|connection|transfer-encoding|authorization)$/i
      .test(name)) continue;
    out[name] = str(value, 2000);
  }
  return out;
}

if (base && !baseUrl) {
  console.log('[log] CUSTOM_PROVIDER_URL tidak valid, provider custom dimatikan');
}

module.exports = !baseUrl ? null : {
  id: 'custom',
  name: String(process.env.CUSTOM_PROVIDER_NAME || 'Custom').slice(0, 40),
  lang: 'id',
  types: ['Movie', 'TvSeries'],
  sections: async () => asArray((await getJson('/sections')).sections)
    .slice(0, 50).map((x) => x && typeof x === 'object'
      ? { key: str(x.key, 80), name: str(x.name, 80) } : null)
    .filter((x) => x && x.key && x.name),
  home: async (section, page) => cleanItems(
    (await getJson(`/home?section=${encodeURIComponent(section)}&page=${num(page, 50) || 1}`)).items),
  search: async (query, page) => cleanItems(
    (await getJson(`/search?q=${encodeURIComponent(query)}&page=${num(page, 50) || 1}`)).items),
  detail: async (detailPath) => {
    const data = await getJson(`/detail?detailPath=${encodeURIComponent(detailPath)}`);
    if (Array.isArray(data)) throw new Error('provider custom detail tidak valid');
    const item = cleanItem(data) || {};
    return {
      ...item,
      description: str(data.description, 4000),
      genre: str(data.genre, 200), country: str(data.country, 100),
      episodes: asArray(data.episodes).slice(0, 5000)
        .map((e) => e && typeof e === 'object' ? {
          se: num(e.se, 100), ep: num(e.ep, 2000),
          name: str(e.name, 80) || `S${num(e.se, 100)} E${num(e.ep, 2000)}`,
        } : null).filter((e) => e && e.ep > 0),
    };
  },
  loadLinks: async (id, detailPath, se, ep) => {
    const data = await getJson(
      `/sources?id=${encodeURIComponent(id)}&detailPath=${encodeURIComponent(detailPath)}&se=${num(se, 100)}&ep=${num(ep, 2000)}`);
    return {
      sources: asArray(data.sources).slice(0, 30)
        .map((x) => x && typeof x === 'object' &&
          /^https?:\/\//i.test(x.url || '') ? {
          label: str(x.label, 80) || 'Custom',
          quality: num(x.quality, 4320), codec: str(x.codec, 40),
          url: str(x.url, 2000), headers: cleanHeaders(x.headers),
        } : null).filter(Boolean),
      captions: asArray(data.captions).slice(0, 50)
        .map((x) => x && typeof x === 'object' &&
          /^https?:\/\//i.test(x.url || '')
          ? { lang: str(x.lang, 40), url: str(x.url, 2000) } : null)
        .filter(Boolean),
    };
  },
};
