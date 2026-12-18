// Local segment store for the Safari recorder.
// IndexedDB keeps segment metadata ("meta") and blobs ("blobs") in separate stores so
// listing/eviction never has to load media bytes into memory. Falls back to an
// in-memory store when IndexedDB is unavailable (e.g. private browsing).

const DB_NAME = 'camera-recorder';
const DB_VERSION = 1;
const META = 'meta';
const BLOBS = 'blobs';

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB tx failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB tx aborted'));
  });
}

class MemoryStore {
  constructor() {
    this.persistent = false;
    this.meta = new Map();
    this.blobs = new Map();
  }

  async init() { return this; }

  async add(meta, blob) {
    this.meta.set(meta.id, { ...meta });
    this.blobs.set(meta.id, blob);
  }

  async updateMeta(id, patch) {
    const cur = this.meta.get(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.meta.set(id, next);
    return next;
  }

  async listMeta() { return [...this.meta.values()].map((m) => ({ ...m })); }

  async getBlob(id) { return this.blobs.get(id) || null; }

  async remove(id) {
    this.meta.delete(id);
    this.blobs.delete(id);
  }

  async clear() {
    this.meta.clear();
    this.blobs.clear();
  }
}

class IndexedDbStore {
  constructor() {
    this.persistent = true;
    this.db = null;
  }

  async init() {
    if (this.db) return this;
    if (typeof indexedDB === 'undefined') throw new Error('IndexedDB unavailable');
    this.db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'id' });
        if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
      req.onblocked = () => reject(new Error('IndexedDB blocked'));
    });
    return this;
  }

  async add(meta, blob) {
    const tx = this.db.transaction([META, BLOBS], 'readwrite');
    tx.objectStore(META).put({ ...meta });
    tx.objectStore(BLOBS).put(blob, meta.id);
    await txDone(tx);
  }

  async updateMeta(id, patch) {
    const tx = this.db.transaction(META, 'readwrite');
    const store = tx.objectStore(META);
    const cur = await reqToPromise(store.get(id));
    if (!cur) { await txDone(tx); return null; }
    const next = { ...cur, ...patch };
    store.put(next);
    await txDone(tx);
    return next;
  }

  async listMeta() {
    const tx = this.db.transaction(META, 'readonly');
    const all = await reqToPromise(tx.objectStore(META).getAll());
    return Array.isArray(all) ? all : [];
  }

  async getBlob(id) {
    const tx = this.db.transaction(BLOBS, 'readonly');
    const blob = await reqToPromise(tx.objectStore(BLOBS).get(id));
    return blob || null;
  }

  async remove(id) {
    const tx = this.db.transaction([META, BLOBS], 'readwrite');
    tx.objectStore(META).delete(id);
    tx.objectStore(BLOBS).delete(id);
    await txDone(tx);
  }

  async clear() {
    const tx = this.db.transaction([META, BLOBS], 'readwrite');
    tx.objectStore(META).clear();
    tx.objectStore(BLOBS).clear();
    await txDone(tx);
  }
}

export async function openSegmentStore() {
  if (typeof indexedDB !== 'undefined') {
    try {
      const store = new IndexedDbStore();
      await store.init();
      return store;
    } catch {
      /* fall through to memory */
    }
  }
  const mem = new MemoryStore();
  await mem.init();
  return mem;
}
