// This child scope handles a single share navigation. Application pages and ordinary
// requests keep their existing network behavior.
const scope = new URL(self.registration.scope);
const receiveUrl = new URL('receive', scope).href;
const app = new URL('../', scope);
const maxFile = 4 * 1024 * 1024;
const maxBody = 8 * 1024 * 1024 + 128 * 1024;
const lifetime = 15 * 60 * 1000;
const maxBatches = 4;

self.addEventListener('install', (event) =>
  event.waitUntil(self.skipWaiting()),
);
self.addEventListener('activate', (event) =>
  event.waitUntil(self.clients.claim()),
);

function review(params) {
  const target = new URL('share', app);
  target.search = params.toString();
  return Response.redirect(target.href, 303);
}
const failure = (code) => review(new URLSearchParams({ imageError: code }));

async function currentOwner() {
  const res = await fetch(new URL('api/auth/me', app), {
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
  });
  if (!res.ok) return null;
  const data = await res.json();
  return typeof data.user?.id === 'string' ? data.user.id : null;
}

async function database() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('skydot:share-images:' + scope.pathname, 1);
    open.onupgradeneeded = () =>
      open.result
        .createObjectStore('batches', { keyPath: 'id' })
        .createIndex('expires', 'expires');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function batchTransaction(mode, work) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('batches', mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = tx.onerror = () =>
        reject(tx.error || new Error('本机暂存不可用'));
      work(tx.objectStore('batches'), (value) => {
        result = value;
      });
    });
  } finally {
    db.close();
  }
}
function stage(batch) {
  return batchTransaction('readwrite', (store) => {
    // Keys only: an old multi-megabyte blob is never loaded to prune it.
    const index = store.index('expires');
    const cursor = index.openKeyCursor(null, 'prev');
    let kept = 0;
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) {
        store.add(batch);
        return;
      }
      if (item.key <= Date.now() || ++kept >= maxBatches)
        store.delete(item.primaryKey);
      item.continue();
    };
  });
}

async function formWithinLimit(request) {
  if (Number(request.headers.get('Content-Length')) > maxBody || !request.body)
    throw new Error('size');
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBody) {
      void reader.cancel().catch(() => {});
      throw new Error('size');
    }
    chunks.push(value);
  }
  return new Response(new Blob(chunks), {
    headers: { 'Content-Type': request.headers.get('Content-Type') || '' },
  }).formData();
}

async function imageType(file) {
  const b = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (
    b.length >= 8 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => v === b[i])
  )
    return 'image/png';
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255)
    return 'image/jpeg';
  if (
    b.length === 12 &&
    String.fromCharCode(...b.slice(0, 4)) === 'RIFF' &&
    String.fromCharCode(...b.slice(8)) === 'WEBP'
  )
    return 'image/webp';
  return null;
}

async function receive(request) {
  try {
    const form = await formWithinLimit(request);
    const images = [];
    const text = new URLSearchParams();
    let totalImageBytes = 0;
    for (const [key, value] of form) {
      if (typeof value === 'string') {
        if (['title', 'text', 'url'].includes(key) && value.trim())
          text.set(key, value.trim());
        continue;
      }
      if (!value.size && !value.name) continue;
      if (key !== 'images' || !value.size) return failure('format');
      totalImageBytes += value.size;
      if (
        value.size > maxFile ||
        images.length >= 4 ||
        totalImageBytes > 8 * 1024 * 1024
      )
        return failure('size');
      const type = await imageType(value);
      if (!type) return failure('format');
      const file = new File(
        [value],
        value.name.replace(/[\\/]/gu, '_').slice(0, 240) || '图片',
        { type },
      );
      try {
        (
          await createImageBitmap(file, { resizeWidth: 1, resizeHeight: 1 })
        ).close();
      } catch {
        return failure('format');
      }
      images.push(file);
    }
    if ([...text.values()].join('\n').length > 64 * 1024)
      return failure('size');
    if (!images.length) return review(text);
    const owner = await currentOwner();
    if (!owner) return failure('auth');
    const id = crypto.randomUUID();
    await stage({
      id,
      owner,
      expires: Date.now() + lifetime,
      images,
      content: [
        ...new Set(
          ['title', 'text', 'url'].map((key) => text.get(key)).filter(Boolean),
        ),
      ].join('\n\n'),
    });
    return review(new URLSearchParams({ imageShare: id }));
  } catch (error) {
    return failure(error?.message === 'size' ? 'size' : 'unavailable');
  }
}
self.addEventListener('fetch', (event) => {
  if (event.request.method === 'POST' && event.request.url === receiveUrl)
    event.respondWith(receive(event.request));
});

self.addEventListener('message', (event) => {
  const { type, id } = event.data || {};
  const port = event.ports[0];
  if (
    !port ||
    !event.source?.url ||
    new URL(event.source.url).origin !== scope.origin ||
    !['read', 'discard'].includes(type) ||
    typeof id !== 'string' ||
    !/^[\da-f-]{36}$/i.test(id)
  )
    return;
  event.waitUntil(
    (async () => {
      try {
        if (type === 'discard') {
          await batchTransaction('readwrite', (store) => store.delete(id));
          port.postMessage({ ok: true });
          return;
        }
        const owner = await currentOwner();
        if (!owner) {
          port.postMessage({ ok: false });
          return;
        }
        const batch = await batchTransaction('readwrite', (store, done) => {
          const get = store.get(id);
          get.onsuccess = () => {
            const item = get.result;
            if (item && item.expires <= Date.now()) {
              store.delete(id);
              return;
            }
            if (item?.owner === owner) done(item);
          };
        });
        port.postMessage(batch ? { ok: true, batch } : { ok: false });
      } catch {
        port.postMessage({ ok: false });
      } finally {
        port.close();
      }
    })(),
  );
});
