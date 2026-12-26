'use strict';
// RedTube (18+): trending /mostviewed, cari ?search= (2026-12-26).
module.exports = require('./mindgeek').make({
  id: 'redtube', name: '🔞 RedTube 18+', label: 'RedTube',
  base: 'https://www.redtube.com', hosts: ['www.redtube.com', 'redtube.com'],
  linkRe: /href="\/(\d{6,})"/,
  trending: (p) => `/mostviewed?page=${p}`,
  search: (q, p) => `/?search=${encodeURIComponent(q)}&page=${p}`,
  detail: (id) => `/${id}`,
});
