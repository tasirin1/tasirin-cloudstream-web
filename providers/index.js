'use strict';

// Registry provider ala CloudStream: sumber terdaftar di sini, rute
// server dan klien hanya bicara ke antarmuka provider, bukan ke
// implementasi sumber tertentu.
const registry = new Map();

function register(provider) {
  if (!provider || typeof provider.id !== 'string' ||
      !/^[a-z0-9_-]{1,40}$/.test(provider.id) ||
      typeof provider.name !== 'string' || !provider.name.trim() ||
      provider.name.length > 80) {
    throw new Error('provider wajib punya id dan name yang valid');
  }
  if (registry.has(provider.id)) {
    throw new Error(`provider ${provider.id} sudah terdaftar`);
  }
  if (provider.lang != null && typeof provider.lang !== 'string') {
    throw new Error(`provider ${provider.id} lang tidak valid`);
  }
  if (provider.types != null && (!Array.isArray(provider.types) ||
      provider.types.some((t) => typeof t !== 'string'))) {
    throw new Error(`provider ${provider.id} types tidak valid`);
  }
  for (const fn of ['sections', 'home', 'search', 'detail', 'loadLinks']) {
    if (typeof provider[fn] !== 'function') {
      throw new Error(`provider ${provider.id} tidak punya ${fn}()`);
    }
  }
  registry.set(provider.id, provider);
  return provider;
}

register(require('./moviebox'));
register(require('./moviebox-web'));
register(require('./xvideos'));
register(require('./xnxx'));
register(require('./pornhub'));
register(require('./redtube'));
register(require('./youporn'));
register(require('./tube8'));
register(require('./porntrex'));
register(require('./sexvid'));
register(require('./eporner'));
const custom = require('./custom');
if (custom) register(custom);

module.exports = {
  register,
  get: (id) => registry.get(id) || null,
  defaultProvider: () => registry.values().next().value,
  list: () => [...registry.values()].map((p) => ({
    id: p.id, name: p.name, lang: p.lang || '', types: p.types || [],
    adult: Boolean(p.adult),
  })),
};
