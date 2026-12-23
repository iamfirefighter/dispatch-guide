const CACHE = 'geumsan-v11';
const TILE_CACHE = 'geumsan-tiles-v1';   // 도로 조각(t_) 파일 내용을 바꿨을 때만 이 번호를 올리세요 (목록 index.json은 자동으로 새것을 받음)
const PRECACHE = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png', './icon-maskable-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== TILE_CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 인터넷 우선: 최신 파일을 받되, 신호가 약해 ms 안에 안 오면 저장해 둔 파일을 먼저 보여 줌 (저장본이 없으면 계속 기다림)
function netFirst(req, ms, cacheName) {
  return new Promise(resolve => {
    let done = false;
    const give = r => { if (!done && r) { done = true; resolve(r); } };
    const t = setTimeout(() => caches.match(req).then(give), ms);
    fetch(req).then(res => {
      clearTimeout(t);
      if (res.ok) { const copy = res.clone(); caches.open(cacheName).then(c => c.put(req, copy)); }
      give(res);
    }).catch(() => {
      clearTimeout(t);
      caches.match(req).then(hit => give(hit || Response.error()));
    });
  });
}

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;

  // 도로 자료 목록(index.json): 새 자료를 올리면 바로 반영되게 인터넷 우선
  if (/\/index\.json$/.test(url.pathname)) {
    e.respondWith(netFirst(req, 3000, TILE_CACHE));
    return;
  }

  // 도로 조각: 저장해 둔 게 있으면 그걸 바로 쓰고, 없으면 받아서 저장
  if (/\/t_\d+_\d+\.json$/.test(url.pathname)) {
    e.respondWith(
      caches.open(TILE_CACHE).then(cache =>
        cache.match(req).then(hit => hit || fetch(req).then(res => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        }))
      )
    );
    return;
  }

  // 그 외: 인터넷이 되면 최신 파일, 4초 안에 안 오거나 안 되면 저장해 둔 파일
  e.respondWith(netFirst(req, 4000, CACHE));
});
