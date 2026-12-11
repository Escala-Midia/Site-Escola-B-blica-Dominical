// sw.js — cache dos ativos + fila offline para gravações no Supabase
const CACHE = 'ebd-v1';
const DB = 'ebd-fila', STORE = 'req';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(['./', './index.html'])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn) {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, mode), out = fn(t.objectStore(STORE));
    t.oncomplete = () => res(out && out.result); t.onerror = () => rej(t.error);
  });
}
async function notify(msg) {
  (await self.clients.matchAll()).forEach(c => c.postMessage(msg));
}

async function flush() {
  const items = await tx('readonly', s => s.getAll());
  let n = 0;
  for (const it of items || []) {
    try {
      const r = await fetch(it.url, { method: it.method, headers: it.headers, body: it.body });
      if (r.ok || (r.status >= 400 && r.status < 500)) { await tx('readwrite', s => s.delete(it.id)); n++; }
    } catch (_) { break; } // ainda sem sinal
  }
  notify({ type: 'flushed', n });
}

self.addEventListener('message', e => { if (e.data === 'flush') e.waitUntil(flush()); });
self.addEventListener('sync', e => { if (e.tag === 'ebd-flush') e.waitUntil(flush()); });

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);

  // Gravações no Supabase (REST): tenta a rede; sem sinal, guarda na fila
  if (req.method !== 'GET' && url.hostname.endsWith('.supabase.co') && url.pathname.startsWith('/rest/')) {
    e.respondWith((async () => {
      const copy = req.clone();
      try { return await fetch(req); }
      catch (_) {
        const headers = {}; copy.headers.forEach((v, k) => { headers[k] = v; });
        const body = await copy.text();
        await tx('readwrite', s => s.add({ url: copy.url, method: copy.method, headers, body }));
        notify({ type: 'queued' });
        try { await self.registration.sync.register('ebd-flush'); } catch (_) {}
        return new Response(null, { status: 202 });
      }
    })());
    return;
  }
  if (req.method !== 'GET') return;

  // Página: rede primeiro, cache se offline
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then(r => { caches.open(CACHE).then(c => c.put('./index.html', r.clone())); return r; })
      .catch(() => caches.match('./index.html')));
    return;
  }
  // Fontes e bibliotecas do CDN: cache primeiro
  if (/fonts\.(googleapis|gstatic)\.com|cdn\.jsdelivr\.net/.test(url.hostname)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => {
      if (r.ok || r.type === 'opaque') { const c2 = r.clone(); caches.open(CACHE).then(c => c.put(req, c2)); }
      return r;
    })));
  }
});
