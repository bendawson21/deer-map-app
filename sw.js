// Service worker: the app shell is cached on install; map tiles and area data are cached by the
// "Save this area" button and also as they are viewed online.
// Tiles live in one cache per area and build ("deer-t-<area>-<build>", or "-topo" for the base map),
// named from the tile URL (tiles/<area>/...?v=<build>), so a rebuilt area gets fresh tiles and the page
// can drop the old build's cache in one go.
importScripts("sw-config.js");
// In the phone app the shell is inside the app but tiles and data are not: REMOTE is where to fetch them.
// They are cached under the app's own addresses, so the page never knows the difference.
const REMOTE = self.DEER_REMOTE || "";
const remote = (url) => REMOTE ? REMOTE + url.href.slice(self.registration.scope.length) : url.href;
const SHELL = "deer-shell-v9";
const DATA = "deer-data-v1";
function tileCache(url) {
  const m = url.pathname.match(/\/tiles\/([^/]+)\//);
  return `deer-t-${m ? m[1] : "x"}-${url.searchParams.get("v") || "topo"}`;
}
const SHELL_FILES = ["./", "index.html", "app.css", "app.js", "nztm.js", "glass-worker.js", "score-core.js", "score-worker.js", "manifest.webmanifest",
  "vendor/leaflet/leaflet.js", "vendor/leaflet/leaflet.css", "icons/icon-192.png", "icons/icon-512.png",
  "sw-config.js"].concat(REMOTE ? [] : ["data/areas.json"]);

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => ![SHELL, DATA].includes(k) && !k.startsWith("deer-t-")).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  const isTile = url.pathname.includes("/tiles/");
  const isData = url.pathname.includes("/data/");
  if (isTile) {
    // tiles never change within a build: cache first, keep what we fetch
    e.respondWith(caches.open(tileCache(url)).then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      try {
        const r = await fetch(REMOTE ? remote(url) : e.request);
        if (r.ok) c.put(e.request, r.clone());
        return r;
      } catch {
        return new Response("", { status: 404 });  // outside the saved area: blank tile
      }
    }));
    return;
  }
  // app shell and data: network first so updates arrive, cache when offline
  // "no-cache" makes the browser check with the server instead of trusting its own HTTP cache, which
  // otherwise serves stale app files for hours after an update
  e.respondWith(fetch(isData ? remote(url) : e.request.url, { cache: "no-cache" }).then((r) => {
    if (r.ok) {
      const copy = r.clone();  // clone now: once the page has read the response it can no longer be copied
      e.waitUntil(caches.open(isData ? DATA : SHELL).then((c) => c.put(e.request, copy)));
    }
    return r;
  }).catch(async () => (await caches.match(e.request, { ignoreSearch: true })) || new Response("Offline", { status: 503 })));
});
