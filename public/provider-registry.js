'use strict';

// Registry provider di browser, pasangan providers/index.js di server.
// Provider klien mendaftar dengan { id, name, sources(id, detailPath,
// se, ep) } dan boleh membawa lastCaptions/lastDiag sesudah sources().
window.Providers = (() => {
  const registry = new Map();
  return {
    register(provider) {
      if (provider && provider.id && typeof provider.sources === 'function') {
        registry.set(provider.id, provider);
      }
      return provider;
    },
    get: (id) => registry.get(id) || null,
    active: () => registry.values().next().value || null,
    list: () => [...registry.values()].map((p) => ({ id: p.id, name: p.name })),
  };
})();
