/* js/cache.js */
// Cache expiry: 30 minutes in milliseconds
const CACHE_EXPIRY = 30 * 60 * 1000;
const DB_NAME = "wikidataCache";
const STORE_NAME = "cache";
let dbPromise = null;

function openCacheDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onerror = (e) => reject(e.target.error);
    request.onsuccess = (e) => {
      const db = e.target.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    request.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "url" });
        store.createIndex("timestamp", "timestamp");
      }
    };
  });
  return dbPromise;
}

function pruneCacheEntries(db) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const index = store.index("timestamp");
    const now = Date.now();
    const keyRange = IDBKeyRange.upperBound(now - CACHE_EXPIRY);
    const request = index.openCursor(keyRange);
    request.onsuccess = (e) => {
      const cursor = e.target.result;
      if (cursor) {
        store.delete(cursor.primaryKey);
        cursor.continue();
      } else {
        resolve();
      }
    };
    request.onerror = (e) => reject(e.target.error);
  });
}

function shortUrlLabel(url) {
  try {
    const u = new URL(url);
    if (u.pathname.includes('Special:EntityData/')) return `EntityData/${u.pathname.split('/').pop()}`;
    if (u.pathname.includes('api.php')) {
      const action = u.searchParams.get('action') || 'api';
      const ids = (u.searchParams.get('ids') || '').split('|').filter(Boolean);
      const props = u.searchParams.get('props') || '';
      return `${action}(${ids.length} ids${props ? `, ${props}` : ''})`;
    }
    if (u.pathname.includes('sparql')) return `wdqs/sparql`;
    return u.host + u.pathname;
  } catch {
    return url.slice(0, 60);
  }
}

function persistentCachedJSONFetch(url) {
  const t0 = Date.now();
  const label = shortUrlLabel(url);
  const directFetch = () => fetch(url).then(r => {
    if (!r.ok) throw new Error("Network response was not ok: " + r.statusText);
    return r.json();
  });
  const dbWithTimeout = Promise.race([
    openCacheDB(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('IndexedDB open timeout')), 2000)),
  ]);
  return dbWithTimeout.then(db => {
    return pruneCacheEntries(db).then(() => {
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const getRequest = store.get(url);
        getRequest.onsuccess = (e) => {
          const entry = e.target.result;
          const now = Date.now();
          if (entry && (now - entry.timestamp < CACHE_EXPIRY)) {
            window.yew?.debug?.logOp?.(`CACHE ${label} (${Date.now() - t0}ms)`);
            resolve(entry.data);
          } else {
            fetch(url)
              .then(response => {
                if (!response.ok) {
                  throw new Error("Network response was not ok: " + response.statusText);
                }
                return response.json();
              })
              .then(data => {
                window.yew?.debug?.logOp?.(`FETCH ${label} OK (${Date.now() - t0}ms)`);
                const newEntry = { url, timestamp: now, data };
                const txWrite = db.transaction(STORE_NAME, "readwrite");
                txWrite.objectStore(STORE_NAME).put(newEntry);
                resolve(data);
              })
              .catch(err => {
                window.yew?.debug?.logOp?.(`FETCH ${label} ERR (${Date.now() - t0}ms): ${err.message || err}`);
                reject(err);
              });
          }
        };
        getRequest.onerror = (e) => reject(e.target.error);
      });
    });
  }).catch(() => directFetch());
}
