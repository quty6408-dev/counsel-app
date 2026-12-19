/* 상담 관리 앱 서비스 워커: 앱 파일을 기기에 보관해 인터넷 없이도 실행되게 합니다.
   상담 기록과 녹음은 여기에서 다루지 않으며, 기기 안의 IndexedDB에만 저장됩니다. */
const CACHE = 'counsel-app-v2.1.0';
const VENDOR = 'counsel-vendor-v1'; // 음성 인식 라이브러리: 앱을 업데이트해도 다시 받지 않도록 따로 보관합니다.
const ASSETS = ['./', './index.html', './doc-import.js', './stt-worker.js', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)));
});
self.addEventListener('activate', e => {
  // 이전 버전의 앱 파일만 지웁니다. 음성 인식 모델(transformers-cache)과 라이브러리는 남깁니다.
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('counsel-app-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('message', e => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

// 여러 스레드로 음성을 계산하려면 페이지가 '교차 출처 격리' 상태여야 해서 보안 헤더를 붙입니다.
function isolate(res) {
  if (!res || res.status === 0 || res.type === 'opaque' || res.type === 'opaqueredirect') return res;
  const h = new Headers(res.headers);
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}
function cacheFirst(cacheName, req, matchOpts) {
  return caches.open(cacheName).then(c => c.match(req, matchOpts).then(r => r || fetch(req).then(res => {
    if (res.ok) c.put(req, res.clone());
    return res;
  })));
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname === 'cdn.jsdelivr.net' && url.pathname.startsWith('/npm/@huggingface/transformers@')) {
    e.respondWith(cacheFirst(VENDOR, req));
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (req.headers.has('range')) return;
  if (req.mode === 'navigate') {
    e.respondWith(caches.match('./index.html').then(r => r || fetch(req)).then(isolate));
    return;
  }
  if (url.pathname.includes('/vendor/')) {
    e.respondWith(cacheFirst(VENDOR, req).then(isolate));
    return;
  }
  e.respondWith(cacheFirst(CACHE, req, { ignoreSearch: true }).then(isolate));
});
