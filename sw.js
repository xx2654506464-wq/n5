const CACHE_NAME = "jlpt-n5-vocab-v15";
const ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js?v=15",
  "./vocab-data.js?v=15",
  "./grammar-data.js?v=15",
  "./book-questions.js?v=15",
  "./grammar-drills.js?v=15",
  "./number-data.js?v=15",
  "./audio-map.js?v=15",
  "./audio-cn-map.js?v=15",
  "./audio-num-map.js?v=15",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png"
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (url.pathname.startsWith("/api/")) return;

  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
