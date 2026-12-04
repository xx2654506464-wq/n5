const CACHE_NAME = "jlpt-n5-vocab-v14";
const ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js?v=14",
  "./vocab-data.js?v=14",
  "./grammar-data.js?v=14",
  "./book-questions.js?v=14",
  "./number-data.js?v=14",
  "./audio-map.js?v=14",
  "./audio-cn-map.js?v=14",
  "./audio-num-map.js?v=14",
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
