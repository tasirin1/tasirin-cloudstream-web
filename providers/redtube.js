'use strict';
// RedTube (18+): trending /mostviewed, cari ?search= (2026-12-26).
module.exports = require('./mindgeek').make({
  id: 'redtube', name: '🔞 RedTube 18+', label: 'RedTube',
  base: 'https://www.redtube.com', hosts: ['www.redtube.com', 'redtube.com'],
  linkRe: /href="\/(\d{6,})"/,
  trending: (p) => `/mostviewed?page=${p}`,
  // IP datacenter kadang dapat varian halaman tanpa video-box;
  // jalur cadangan ini dicoba berurutan bila parse kosong.
  fallbacks: (p) => ['/mostviewed', `/?search=popular&page=${p}`, '/'],
  search: (q, p) => `/?search=${encodeURIComponent(q)}&page=${p}`,
  detail: (id) => `/${id}`,
});
