'use strict';

// Satu daftar suffix publik bersama server.js + providers/custom.js:
// suffix negara dua label dan suffix multi-tenant (tenant lain bukan
// domain yang sama). Dulu dua daftar terpisah dan tidak sinkron:
// hf.space/r2.dev/tumblr hanya di custom, cloudapp/digitalocean
// regional tidak tertangani di keduanya, sehingga redirect/segmen
// bisa menyeberang ke tenant lain dengan cookie/header induk.
const PUBLIC_SUFFIXES = new Set([
  // Suffix negara (dua label).
  'co.id', 'ac.id', 'sch.id', 'go.id', 'mil.id', 'or.id', 'web.id', 'my.id',
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'org.nz', 'net.nz', 'ac.nz', 'govt.nz',
  'co.za', 'org.za', 'net.za', 'gov.za',
  'com.br', 'net.br', 'org.br', 'gov.br', 'com.mx', 'org.mx', 'gob.mx',
  'com.ar', 'net.ar', 'org.ar', 'gob.ar', 'com.tr', 'org.tr', 'gov.tr',
  'co.kr', 'or.kr', 'ne.kr', 'ac.kr', 'go.kr',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'com.tw', 'org.tw', 'gov.tw',
  'com.hk', 'org.hk', 'gov.hk', 'com.sg', 'org.sg', 'gov.sg',
  'com.my', 'org.my', 'gov.my', 'co.th', 'or.th', 'ac.th', 'go.th',
  'com.vn', 'org.vn', 'gov.vn', 'com.ph', 'org.ph', 'gov.ph',
  'co.in', 'org.in', 'net.in', 'ac.in', 'gov.in',
  'com.pk', 'org.pk', 'gov.pk', 'com.bd', 'org.bd', 'gov.bd',
  'co.il', 'org.il', 'gov.il', 'com.ua', 'org.ua', 'gov.ua',
  'co.ke', 'or.ke', 'ac.ke', 'go.ke', 'com.ng', 'org.ng', 'gov.ng',
  'com.sa', 'org.sa', 'gov.sa', 'com.ae', 'org.ae', 'gov.ae',
  'com.co', 'org.co', 'gov.co', 'com.pe', 'org.pe', 'gob.pe',
  'com.eg', 'org.eg', 'gov.eg', 'com.qa', 'gov.qa', 'com.kw',
  'gov.kw', 'com.lk', 'gov.lk', 'com.np', 'gov.np', 'com.mm',
  'gov.mm', 'com.kh', 'gov.kh', 'com.la', 'gov.la', 'com.fj',
  'com.gh', 'gov.gh', 'co.tz', 'go.tz', 'co.ug', 'go.ug',
  'com.et', 'gov.et', 'com.dz', 'gov.dz', 'com.tn', 'gov.tn',
  'com.ma', 'gov.ma', 'com.jo', 'gov.jo', 'com.lb', 'gov.lb',
  'com.iq', 'gov.iq', 'com.om', 'gov.om', 'com.bh', 'gov.bh',
  'com.uy', 'gub.uy', 'com.py', 'gov.py', 'com.bo', 'gob.bo',
  'com.ec', 'gob.ec', 'com.gt', 'gob.gt', 'com.cu', 'gov.cu',
  'com.do', 'gob.do', 'com.pa', 'gob.pa', 'com.cr', 'go.cr',
  'com.sv', 'gob.sv', 'com.hn', 'gob.hn', 'com.ni', 'gob.ni',
  'co.cr', 'co.ve', 'gob.ve', 'com.cl', 'gob.cl', 'gob.mx',
  'com.pt', 'org.pt', 'gov.pt', 'com.gr', 'gov.gr', 'com.ro',
  'gov.ro', 'com.hu', 'gov.hu', 'com.cz', 'gov.cz', 'com.sk',
  'gov.sk', 'com.hr', 'gov.hr', 'com.rs', 'gov.rs', 'com.bg',
  'gov.bg', 'com.lt', 'gov.lt', 'com.lv', 'gov.lv', 'com.ee',
  'gov.ee', 'com.by', 'gov.by', 'com.kz', 'gov.kz', 'com.uz',
  'gov.uz', 'com.ge', 'gov.ge', 'com.am', 'gov.am', 'com.az',
  'gov.az', 'co.ir', 'gov.ir', 'com.af', 'gov.af',
  // Hosting multi-tenant: satu label di depan suffix = tenant.
  'github.io', 'gitlab.io', 'bitbucket.io', 'codeberg.page',
  'sourceforge.io', 'readthedocs.io', 'rtfd.io', 'gitbook.io',
  'herokuapp.com', 'netlify.app', 'vercel.app', 'pages.dev',
  'workers.dev', 'r2.dev', 'deno.dev', 'fly.dev', 'onrender.com',
  'railway.app', 'up.railway.app', 'koyeb.app', 'hf.space',
  'streamlit.app', 'repl.co', 'replit.dev', 'replit.app', 'glitch.me',
  'surge.sh', 'pythonanywhere.com', 'ondigitalocean.app',
  'amplifyapp.com', 'trycloudflare.com', 'ngrok.io', 'ngrok.app',
  'ngrok-free.app', 'loca.lt', 'notion.site', 'webflow.io',
  'wixsite.com', 'neocities.org', 'blogspot.com', 'wordpress.com',
  'tumblr.com', 'firebaseapp.com', 'web.app', 'appspot.com',
  'azurewebsites.net', 'azureedge.net', 'trafficmanager.net',
  'cloudapp.net', 'supabase.co', 'cloudfront.net',
  // Penyimpanan objek / CDN multi-tenant.
  's3.amazonaws.com', 'storage.googleapis.com',
  'storage-download.googleapis.com', 'firebasestorage.googleapis.com',
  'blob.core.windows.net', 'file.core.windows.net',
  'queue.core.windows.net', 'table.core.windows.net',
  'r2.cloudflarestorage.com', 'digitaloceanspaces.com',
  'cloudapp.azure.com', 'googleusercontent.com', 'on.aws',
  'backblazeb2.com', 'wasabisys.com',
  'cloudfunctions.net', 'firebaseio.com', 'firebasedatabase.app',
  'azurefd.net', 'csb.app', 'shinyapps.io', 'gradio.live',
  'deno.net', 'stackblitz.io', 'codesandbox.io', 'gitpod.io',
  'blogspot.co.id', 'blogspot.co.uk', 'blogspot.com.au',
  'blogspot.ca', 'blogspot.de', 'blogspot.fr', 'blogspot.in',
  'blogspot.jp', 'blogspot.co.nz', 'blogspot.com.br',
  'blogspot.mx', 'blogspot.it', 'blogspot.es', 'blogspot.nl',
]);
// Suffix regional: bentuk tenant.<region>.<suffix>, jadi registrable
// domain wajib menyertakan label tenant DAN region. Suffix biasa
// saja membuat bucket1.sgp1.* dan bucket2.sgp1.* terlihat se-domain.
const REGIONAL_SUFFIXES = [
  'digitaloceanspaces.com', 'cloudapp.azure.com',
  'azurestaticapps.net', 'azurecontainer.io',
  'run.app', 'linodeobjects.com',
  'vultrobjects.com', 'elasticbeanstalk.com',
];
function isIpHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  return host.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
    /^\d+(\.\d+)*$/.test(host) || /^0x[0-9a-f]+$/i.test(host);
}
function registrableDomain(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  const parts = host.split('.').filter(Boolean);
  // IP dan host satu/dua label tidak punya registrable domain:
  // kembalikan host utuh supaya 45.67.89.10 tidak "se-domain"
  // dengan evil.89.10.
  if (isIpHost(host) || parts.length <= 2) return host;
  // Bentuk tenant tidak pola tenant.region.base: label tenant di
  // paling kiri (azurestaticapps: nama.partisi.region.partisi.base;
  // azurecontainerapps: app.envhash.region.base) dan ELB regional
  // (nama.region.elb.amazonaws.com). Host utuh = batas tenant.
  if (host.endsWith('.azurestaticapps.net') ||
      host.endsWith('.azurecontainerapps.io') ||
      host.endsWith('.elb.amazonaws.com')) return host;
  // S3/Wasabi/B2 regional: bucket.s3.<region>.amazonaws.com,
  // bucket.s3-<region>.amazonaws.com, bucket.s3-website-<region>.*,
  // s3.<region>.amazonaws.com (path-style). Bucket bisa bertitik,
  // jadi host utuh adalah batas tenant teraman.
  if (/(^|\.)s3(?:-website)?(?:[.-][a-z0-9-]+)?\.(?:amazonaws\.com|wasabisys\.com|backblazeb2\.com)$/
    .test(host)) return host;
  // API Gateway / Lambda URL regional AWS.
  if (/^[^.]+\.execute-api\.[^.]+\.amazonaws\.com$/.test(host) ||
      /^[^.]+\.lambda-url\.[^.]+\.on\.aws$/.test(host)) return host;
  // App Engine regional: tenant.<region>.r.appspot.com.
  if (host.endsWith('.r.appspot.com') && parts.length >= 5) {
    return parts.slice(-5).join('.');
  }
  for (const base of REGIONAL_SUFFIXES) {
    if (!host.endsWith(`.${base}`)) continue;
    const baseLabels = base.split('.').length;
    // tenant.region.base terpanjang yang relevan; host yang hanya
    // tenant.base/region.base dikembalikan utuh.
    return parts.length >= baseLabels + 2
      ? parts.slice(-(baseLabels + 2)).join('.') : host;
  }
  for (const labels of [4, 3, 2]) {
    if (parts.length < labels) continue;
    if (PUBLIC_SUFFIXES.has(parts.slice(-labels).join('.'))) {
      return parts.slice(-(labels + 1)).join('.');
    }
  }
  return parts.slice(-2).join('.');
}

module.exports = { PUBLIC_SUFFIXES, REGIONAL_SUFFIXES, isIpHost,
  registrableDomain };
