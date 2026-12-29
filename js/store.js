/* Keeps scans on this device. Photos are far too big for localStorage (about
   5 MB in total), so they go in IndexedDB; small settings use localStorage.

   scans:  { id, name, created, updated, deleted, pages: [look and corners] }
   photos: { id, blob }   original photo, written once
   thumbs: { id, blob }   finished page preview, by page id */
const Store = (() => {
  const SETTINGS = 'docscanner.settings';
  const PAGE_FIELDS = ['id', 'photoId', 'corners', 'rotation', 'filter', 'brightness', 'contrast', 'check'];
  let db = null;

  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

  const result = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const finished = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('Could not save'));
  });

  /* Resolves to false when the browser doesn't allow storage. */
  async function open() {
    try {
      const request = indexedDB.open('docscanner', 1);
      request.onupgradeneeded = () => {
        for (const name of ['scans', 'photos', 'thumbs']) request.result.createObjectStore(name, { keyPath: 'id' });
      };
      db = await result(request);
      db.onversionchange = () => db.close();
    } catch (err) {
      console.warn('Scans cannot be saved in this browser.', err);
    }
    return Boolean(db);
  }

  /* All in one transaction: a scan is saved completely or not at all. */
  async function save(scan) {
    if (!scan.pages.length && !scan.stored) return;
    const tx = db.transaction(['scans', 'photos', 'thumbs'], 'readwrite');
    const done = finished(tx);
    const photos = new Set(), thumbs = new Map();
    tx.objectStore('scans').put({
      id: scan.id, name: scan.name, created: scan.created, updated: scan.updated, deleted: !scan.pages.length,
      pages: scan.pages.map((p) => Object.fromEntries(PAGE_FIELDS.map((f) => [f, p[f]]))),
    });
    for (const p of scan.pages) {
      if (!scan.photos.has(p.photoId) && !photos.has(p.photoId)) {
        photos.add(p.photoId);
        tx.objectStore('photos').put({ id: p.photoId, blob: p.blob });
      }
      if (p.thumbStale) tx.objectStore('thumbs').delete(p.id);
      else if (p.thumbBlob && p.thumbBlob !== p.thumbSaved) {
        thumbs.set(p, p.thumbBlob);
        tx.objectStore('thumbs').put({ id: p.id, blob: p.thumbBlob });
      }
    }
    await done;
    scan.stored = true;
    photos.forEach((id) => scan.photos.add(id));
    thumbs.forEach((blob, p) => { p.thumbSaved = blob; });
  }

  async function load(id) {
    const tx = db.transaction(['scans', 'photos', 'thumbs']);
    const record = await result(tx.objectStore('scans').get(id));
    if (!record || record.deleted) return null;
    const pages = await Promise.all(record.pages.map(async (p) => {
      const [photo, thumb] = await Promise.all([result(tx.objectStore('photos').get(p.photoId)), result(tx.objectStore('thumbs').get(p.id))]);
      return photo && { ...p, blob: photo.blob, thumbBlob: thumb?.blob, thumbSaved: thumb?.blob };
    }));
    const usable = pages.filter(Boolean);
    return { ...record, pages: usable, stored: true, photos: new Set(usable.map((p) => p.photoId)) };
  }

  /* Newest first: { id, name, updated, count, cover } */
  async function list() {
    const tx = db.transaction(['scans', 'thumbs']);
    const records = (await result(tx.objectStore('scans').getAll())).filter((s) => !s.deleted);
    records.sort((a, b) => b.updated - a.updated);
    return Promise.all(records.map(async (s) => ({
      id: s.id, name: s.name, updated: s.updated, count: s.pages.length,
      cover: (await result(tx.objectStore('thumbs').get(s.pages[0].id)))?.blob,
    })));
  }

  /* A deleted scan is only marked at first, so that it can be brought back. */
  async function setDeleted(id, deleted) {
    const tx = db.transaction('scans', 'readwrite');
    const done = finished(tx);
    const record = await result(tx.objectStore('scans').get(id));
    if (record) tx.objectStore('scans').put({ ...record, deleted });
    await done;
  }

  /* Free the space of deleted scans and pages, except those in `keep`
     (scan ids, page ids and photo ids that can still be undone). */
  async function tidy(keep) {
    const tx = db.transaction(['scans', 'photos', 'thumbs'], 'readwrite');
    const done = finished(tx);
    const used = new Set(keep);
    for (const s of await result(tx.objectStore('scans').getAll())) {
      if (s.deleted && !keep.has(s.id)) tx.objectStore('scans').delete(s.id);
      else for (const p of s.pages) used.add(p.photoId).add(p.id);
    }
    for (const name of ['photos', 'thumbs']) {
      for (const key of await result(tx.objectStore(name).getAllKeys())) if (!used.has(key)) tx.objectStore(name).delete(key);
    }
    await done;
  }

  function settings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS)) || {}; } catch { return {}; }
  }
  function saveSettings(patch) {
    try { localStorage.setItem(SETTINGS, JSON.stringify({ ...settings(), ...patch })); } catch { /* storage is off: keep the defaults */ }
  }

  return { newId, open, save, load, list, setDeleted, tidy, settings, saveSettings };
})();
