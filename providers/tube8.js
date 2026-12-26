'use strict';
// Tube8 (18+): trending /mostviewed.html, cari /searches.html?q= (2026-12-26).
module.exports = require('./mindgeek').make({
  id: 'tube8', name: '🔞 Tube8 18+', label: 'Tube8',
  base: 'https://www.tube8.com', hosts: ['www.tube8.com', 'tube8.com'],
  linkRe: /href=["'](?:https?:\/\/[^/'"]+)?\/porn-video\/(\d+)\//,
  trending: (p) => `/mostviewed.html?page=${p}`,
  search: (q, p) => `/searches.html?q=${encodeURIComponent(q)}&page=${p}`,
  detail: (id) => `/porn-video/${id}/`,
});
