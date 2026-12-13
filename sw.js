/* 旅のしおり オフライン版の保存係（Service Worker）
   - 画面のファイルは、入れたときに全部まとめて保存し、いつも保存したものから出す（電波がなくても同じ速さで開く）
   - 写真・文字の形・見たことのある地図は、一度出したものを保存して次から使う
   __VER__ と __FILES__ は build.js が入れる。中身が変わると __VER__ が変わり、新しい版が全部そろってから入れかわる */
const APP = 'shiori-app-7d6801621e92';
const FILES = ["./","app.js","icon/icon-180.png","icon/icon-192.png","icon/icon-512.png","icon/icon-mask.png","manifest.webmanifest","pages/art.html","pages/bt.html","pages/dl.html","pages/ed.html","pages/fr.html","pages/uk.html","vendor/images/layers-2x.png","vendor/images/layers.png","vendor/images/marker-icon-2x.png","vendor/images/marker-icon.png","vendor/images/marker-shadow.png","vendor/leaflet.css","vendor/leaflet.js","vendor/opening_hours.min.js","vendor/suncalc.js"];
const IMG = 'shiori-img', FONT = 'shiori-font', TILE = 'shiori-tile';
const TILE_MAX = 1200;

self.addEventListener('install', e => {
  e.waitUntil(caches.open(APP).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith('shiori-app-') && k !== APP).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

/** 保存してあればそれを、なければ取ってきて保存する */
async function first(cacheName, req, get) {
  const c = await caches.open(cacheName);
  const hit = await c.match(req.url, { ignoreVary: true });
  if (hit) return hit;
  const res = await get();
  if (res.ok || res.type === 'opaque') { try { await c.put(req.url, res.clone()); } catch (e) { /* いっぱいのときは保存しない */ } }
  return res;
}
/** 写真は、できれば中身の分かる形（cors）で取る。だめなサイトの写真は、ページが頼んだとおりに取る */
const image = req => fetch(req.url, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' }).then(r => (r.ok ? r : fetch(req)), () => fetch(req));
/** 地図の画像。まとめて先取りはせず（配布元の決まり）、見たものだけ残す */
async function tile(req) {
  const c = await caches.open(TILE);
  const hit = await c.match(req.url, { ignoreVary: true });
  const age = hit ? Date.now() - Date.parse(hit.headers.get('date') || 0) : Infinity;
  if (hit && age < 14 * 864e5) return hit;
  try {
    const res = await fetch(new Request(req.url, { mode: 'cors', credentials: 'omit', referrer: req.referrer || undefined, referrerPolicy: 'strict-origin-when-cross-origin' }));
    if (res.ok) {
      await c.put(req.url, res.clone()).catch(() => {});
      if (Math.random() < .02) { const ks = await c.keys(); await Promise.all(ks.slice(0, Math.max(0, ks.length - TILE_MAX)).map(k => c.delete(k))); }
    }
    return res;
  } catch (e) {
    if (hit) return hit;
    throw e;
  }
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === location.origin) {
    const base = new URL('./', location.href).href;
    if (!req.url.startsWith(base)) return;
    const path = u.origin + u.pathname;
    const name = path === base + 'index.html' ? base : path;
    e.respondWith(caches.open(APP).then(c => c.match(name)).then(hit => hit || fetch(req)));
    return;
  }
  if (u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com') {
    e.respondWith(first(FONT, req, () => fetch(req.url, { mode: 'cors', credentials: 'omit' })));
    return;
  }
  if (u.hostname === 'tile.openstreetmap.org') { e.respondWith(tile(req)); return; }
  if (req.destination === 'image') e.respondWith(first(IMG, req, () => image(req)));
});
