'use strict';

// Provider custom lewat env Koyeb: CUSTOM_PROVIDER_URL menunjuk API JSON
// sederhana (format di README), CUSTOM_PROVIDER_NAME nama tampilannya.
// Kosong = tidak terdaftar. Ini cara menambah sumber tanpa ubah kode.
// Keamanan: https wajib, redirect hanya ke host publik https, respons
// JSON dibatasi 2 MB supaya upstream nakal tidak menguras memori.
const dns = require('dns');
const { Agent, fetch: undiciFetch } = require('undici');
const base = String(process.env.CUSTOM_PROVIDER_URL || '').replace(/\/+$/, '');

// Daftar host privat sama persis dengan moviebox.js.
function is6to4Private(host) {
  const m = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/.exec(host);
  if (!m) return false;
  const a = parseInt(m[1], 16); const b = parseInt(m[2], 16);
  return isPrivateHost(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
}
function isPrivateHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  return host === 'localhost' || host.endsWith('.localhost') ||
    host.endsWith('.local') || host === '::1' || host === '::' ||
    /^fe[89ab][0-9a-f]:/.test(host) || /^f[cd][0-9a-f]{2}:/.test(host) ||
    host.startsWith('::ffff:') || host.startsWith('64:ff9b:') ||
    /^::[0-9a-f]{1,4}:/.test(host) || host.startsWith('2002:') ||
    host.startsWith('2001:0:') || host.startsWith('2001:db8:') ||
    host.startsWith('100::') || /^ff[0-9a-f]{2}:/.test(host) ||
    /^fe[c-f][0-9a-f]:/.test(host) ||
    /^(0\.|127\.|10\.|192\.168\.|169\.254\.|192\.0\.0\.|192\.31\.196\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^(22[4-9]\.|23\d\.|24\d\.|25[0-5]\.)/.test(host) ||
    /^(192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|198\.1[89]\.|192\.88\.99\.)/.test(host) ||
    /^\d+$/.test(host) || /^[0-9a-f]{1,4}(:[0-9a-f]{0,4}){2,}$/.test(host) && host.startsWith('::');
}
async function lookupWithTimeout(host, ms = 3000) {
  let timer;
  try {
    return await Promise.race([
      dns.promises.lookup(host, { all: true, verbatim: true }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('DNS upstream timeout')), ms);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function assertPublicHttps(url, deadline = 0) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password) {
    throw new Error('provider custom wajib https');
  }
  if (target.port && target.port !== '443') {
    throw new Error('provider custom port tidak diizinkan');
  }
  if (isPrivateHost(target.hostname)) throw new Error('host tidak diizinkan');
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (/^[\d.]+$/.test(host) || host.includes(':')) return;
  const budget = deadline
    ? Math.min(3000, deadline - Date.now()) : 3000;
  if (budget <= 0) throw new Error('provider custom deadline habis');
  const records = await lookupWithTimeout(host, budget);
  if (!records.length || records.some((r) => isPrivateHost(r.address))) {
    throw new Error('host tidak diizinkan');
  }
}

function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  const host = String(hostname).replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isPrivateHost(host)) { callback(new Error('host tidak diizinkan')); return; }
  let settled = false;
  const done = (err, ...args) => {
    if (settled) return; settled = true; clearTimeout(timer); callback(err, ...args);
  };
  const timer = setTimeout(() => done(new Error('DNS upstream timeout')), 3000);
  dns.lookup(host, { all: true, verbatim: true }, (err, records) => {
    if (err) { done(err); return; }
    if (!records.length || records.some((r) => isPrivateHost(r.address))) {
      done(new Error('host tidak diizinkan')); return;
    }
    if (options && options.all) done(null, records);
    else done(null, records[0].address, records[0].family);
  });
}
const guardedDispatcher = new Agent({ connect: { lookup: guardedLookup } });
const SECOND_LEVEL_SUFFIXES = new Set(['co.id', 'or.id', 'ac.id', 'sch.id',
  'go.id', 'co.uk', 'org.uk', 'com.au', 'net.au', 'com.br', 'co.jp',
  'co.kr', 'com.cn', 'com.tw', 'com.sg', 'com.my', 'co.in',
  // Suffix publik multi-tenant: tenant lain bukan domain yang sama.
  'github.io', 'gitlab.io', 'vercel.app', 'pages.dev', 'workers.dev',
  'netlify.app', 'herokuapp.com', 'onrender.com', 'railway.app',
  'fly.dev', 'deno.dev', 'web.app', 'firebaseapp.com', 'appspot.com',
  'azurewebsites.net', 'cloudfront.net', 'blogspot.com',
  'wordpress.com', 'tumblr.com', 'surge.sh', 'glitch.me', 'repl.co',
  'replit.dev', 'streamlit.app', 'hf.space']);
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
      !parsed.search && !parsed.hash &&
      (!parsed.port || parsed.port === '443') &&
      !isPrivateHost(parsed.hostname)) baseUrl = parsed;
} catch { baseUrl = null; }

async function getJson(path) {
  let current = base + path;
  const deadline = Date.now() + 20000;
  for (let hop = 0; hop < 4; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('provider custom deadline habis');
    await assertPublicHttps(current, deadline);
    if (Date.now() >= deadline) {
      throw new Error('provider custom deadline habis');
    }
    const res = await undiciFetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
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
const STREAM_HEADER_ALLOW = /^(referer|cookie|origin|user-agent|accept|accept-language|range)$/i;
const STREAM_HEADER_SIGN = /^x-(sign|signature)[a-z0-9-]{0,40}$/i;
function cleanHeaders(headers) {
  const out = {};
  for (const [name, value] of
    Object.entries(headers && typeof headers === 'object' ? headers : {})) {
    if (Object.keys(out).length >= 12) break;
    if (!STREAM_HEADER_ALLOW.test(name) && !STREAM_HEADER_SIGN.test(name)) continue;
    out[name] = str(value, 2000).replace(/[\r\n]/g, '');
  }
  return out;
}

if (base && !baseUrl) {
  console.log('[log] CUSTOM_PROVIDER_URL tidak valid, provider custom dimatikan');
}

module.exports = !baseUrl ? null : {
  id: 'custom',
  name: String(process.env.CUSTOM_PROVIDER_NAME || 'Custom').trim().slice(0, 40) || 'Custom',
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
