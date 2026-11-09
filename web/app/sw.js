// Muse Friends service worker — offline shell only (G11, visual
// overhaul 6 Nov 2026). Caches the static assets the app chrome
// needs (fonts, icons, stylesheet, manifest), so the app still
// opens offline. It NEVER caches app.js, index.html, or any API
// request: those always go to the network, so a deploy is never
// hidden behind a stale worker.
// Fix pass 2: the stylesheet is the one shell asset whose staleness
// is user-visible as a bug. app.js is never cached, so a deploy
// that changes CSS shipped new JS with the previous deploy's CSS
// for one visit, and the board rendered new markup under old rules
// — the Confirmed pill went blank (cream-on-cream) and the meta
// line wrapped mid-phrase, exactly what the 8 Nov re-check saw.
// style.css is therefore network-first: fresh rules on every online
// load, the cached copy only when the network fails. Fonts, icons
// and the manifest stay stale-while-revalidate — a stale font or
// icon is invisible, a stale stylesheet is not. The cache name is
// bumped (v1 -> v2) so the new worker installs, caches the current
// assets, and takes over; the first load after this deploy still
// runs under the old worker, so a visual check must load the page
// twice (once to install v2, once to see it). Version the cache
// name whenever this file's asset list changes.
const CACHE = "muse-friends-shell-v2";
// Paths are relative to this file (/app/sw.js) for cache.addAll.
const ASSETS = [
  "style.css",
  "manifest.json",
  "icon-192.png",
  "icon-512.png",
  "apple-touch-icon.png",
  "../fonts/ibm-plex-sans-latin.woff2",
  "../fonts/ibm-plex-mono-400.woff2",
  "../fonts/ibm-plex-mono-500.woff2",
  "../favicon.svg",
  "../favicon-32.png",
];
function isShellAsset(url) {
  if (url.origin !== self.location.origin) return false;
  for (const a of ASSETS) {
    const suffix = a.replace(/^\.\.\//, "");
    if (url.pathname === "/" + suffix || url.pathname.endsWith("/" + suffix)) return true;
  }
  return false;
}
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (!isShellAsset(url)) return; // app.js, index.html and API calls: network only.
  // Network-first for the stylesheet (see the header note): fresh
  // rules on every online load, so a CSS deploy is never one visit
  // behind the JS that renders under it; the cached copy is only
  // the offline fallback.
  if (url.pathname.endsWith("/style.css")) {
    event.respondWith(
      caches.open(CACHE).then((cache) =>
        fetch(event.request).then((res) => {
          if (res && res.ok) cache.put(event.request, res.clone());
          return res;
        }).catch(() => cache.match(event.request))
      )
    );
    return;
  }
  event.respondWith(
    caches.open(CACHE).then((cache) =>
      cache.match(event.request).then((cached) => {
        const fresh = fetch(event.request).then((res) => {
          if (res && res.ok) cache.put(event.request, res.clone());
          return res;
        }).catch(() => cached);
        return cached || fresh;
      })
    )
  );
});
