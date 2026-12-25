'use strict';

// Registry provider ala CloudStream: sumber terdaftar di sini, rute
// server dan klien hanya bicara ke antarmuka provider, bukan ke
// implementasi sumber tertentu.
const registry = new Map();

function register(provider) {
  if (!provider || !provider.id || !provider.name) {
    throw new Error('provider wajib punya id dan name');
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
const custom = require('./custom');
if (custom) register(custom);

module.exports = {
  register,
  get: (id) => registry.get(id) || null,
  defaultProvider: () => registry.values().next().value,
  list: () => [...registry.values()].map((p) => ({
    id: p.id, name: p.name, lang: p.lang || '', types: p.types || [],
  })),
};
