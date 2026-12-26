'use strict';
// YouPorn (18+): trending /most_viewed/, cari /search/?query= (2026-12-26).
module.exports = require('./mindgeek').make({
  id: 'youporn', name: '🔞 YouPorn 18+', label: 'YouPorn',
  base: 'https://www.youporn.com', hosts: ['www.youporn.com', 'youporn.com'],
  linkRe: /href=["'](?:https?:\/\/[^/'"]+)?\/watch\/(\d+)\//,
  trending: (p) => `/most_viewed/?page=${p}`,
  search: (q, p) => `/search/?query=${encodeURIComponent(q)}&page=${p}`,
  detail: (id) => `/watch/${id}/`,
});
