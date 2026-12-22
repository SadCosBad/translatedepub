// Tiny promise wrapper around IndexedDB. Jobs and chapters are stored here so
// that a crawl/translation can be paused, the tab closed, and resumed later.
const DB_NAME = 'chapterbound';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('chapters')) {
        const s = db.createObjectStore('chapters', { keyPath: ['jobId', 'index'] });
        s.createIndex('byJob', 'jobId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

export async function putJob(job) { return wrap((await store('jobs', 'readwrite')).put(job)); }
export async function getJob(id) { return wrap((await store('jobs')).get(id)); }
export async function listJobs() {
  const all = await wrap((await store('jobs')).getAll());
  return all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function putChapter(ch) { return wrap((await store('chapters', 'readwrite')).put(ch)); }
export async function putChapters(chs) {
  const db = await open();
  const tx = db.transaction('chapters', 'readwrite');
  const s = tx.objectStore('chapters');
  for (const ch of chs) s.put(ch);
  return new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
}
export async function getChapter(jobId, index) { return wrap((await store('chapters')).get([jobId, index])); }
export async function listChapters(jobId) {
  const s = await store('chapters');
  const all = await wrap(s.index('byJob').getAll(jobId));
  return all.sort((a, b) => a.index - b.index);
}

export async function deleteJob(jobId) {
  const db = await open();
  const tx = db.transaction(['jobs', 'chapters'], 'readwrite');
  tx.objectStore('jobs').delete(jobId);
  const range = IDBKeyRange.bound([jobId, -Infinity], [jobId, Infinity]);
  tx.objectStore('chapters').delete(range);
  return new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
}

export async function deleteChapter(jobId, index) { return wrap((await store('chapters', 'readwrite')).delete([jobId, index])); }
