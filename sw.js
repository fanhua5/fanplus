/* 极简 Service Worker：让应用可"添加到主屏幕"并可离线打开外壳。
 * 策略：静态资源网络优先（保证更新），失败回退缓存；行情接口不缓存，始终走网络。 */
const CACHE = "fanplus-shell-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // 行情接口始终走网络，避免拿到过期数据
  if (/gtimg\.cn$|eastmoney\.com$/.test(url.hostname)) return;
  if (url.origin !== self.location.origin) return;

  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res && res.ok) {
        const c = await caches.open(CACHE);
        c.put(req, res.clone()).catch(() => {});
      }
      return res;
    } catch (err) {
      const c = await caches.open(CACHE);
      const hit = await c.match(req);
      if (hit) return hit;
      throw err;
    }
  })());
});
