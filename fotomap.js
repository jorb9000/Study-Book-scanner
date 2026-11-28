/* Boekscanner — fotomodus: opnames van de lamp als losse foto's in een map op de computer.
   Gebruikt de File System Access API (Chrome en Edge; Safari kan dit niet).
   De map wordt per boek één keer gekozen en onthouden. Mapstructuur:
     <boekmap>/p0007-0008.jpg             (pagina's vóór het eerste hoofdstuk)
     <boekmap>/03 Geheugen/p0042-0043.jpg (per hoofdstuk een submap)
   De map zelf is de bron: welke pagina's er zijn, lezen we uit de bestandsnamen. */

export const canUseFolders = () => typeof window.showDirectoryPicker === 'function';

/* ---------- Onthouden welke map bij welk boek hoort ---------- */

const store = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('boekscanner-mappen', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('dirs', { keyPath: 'bookId' });
      req.onsuccess = () => { this._db = req.result; resolve(this._db); };
      req.onerror = () => reject(req.error);
    });
  },
  async run(mode, fn) {
    const d = await this.open();
    return new Promise((resolve, reject) => {
      const t = d.transaction('dirs', mode);
      const r = fn(t.objectStore('dirs'));
      t.oncomplete = () => resolve(r && r.result);
      t.onerror = () => reject(t.error);
    });
  },
};

export async function getDir(bookId) {
  const r = await store.run('readonly', s => s.get(bookId));
  return r ? r.handle : null;
}

export function forgetDir(bookId) {
  return store.run('readwrite', s => s.delete(bookId));
}

/** Laat de gebruiker een map kiezen (moet vanuit een klik). */
export async function chooseDir(bookId) {
  const handle = await window.showDirectoryPicker({ id: 'boekscanner', mode: 'readwrite', startIn: 'documents' });
  await store.run('readwrite', s => s.put({ bookId, handle }));
  return handle;
}

/** 'granted', 'prompt' of 'denied'. Met ask=true wordt er (vanuit een klik) om toestemming gevraagd. */
export async function access(handle, ask = false) {
  if (!handle) return 'none';
  const opts = { mode: 'readwrite' };
  try {
    let p = handle.queryPermission ? await handle.queryPermission(opts) : 'granted';
    if (p !== 'granted' && ask && handle.requestPermission) p = await handle.requestPermission(opts);
    return p;
  } catch { return 'denied'; }
}

/* ---------- Namen ---------- */

const pad = (n) => String(n).padStart(4, '0');

/** p0042-0043.jpg voor twee pagina's, p0042.jpg voor één. */
export function fileName(from, n) {
  return n === 2 ? `p${pad(from)}-${pad(from + 1)}.jpg` : `p${pad(from)}.jpg`;
}

/** Mapnaam voor een hoofdstuk: "3. Geheugen" → "03 Geheugen"; zonder nummer krijgt hij zijn volgnummer. */
export function chapterFolder(title, index) {
  const clean = (s) => s.replace(/[\/\\:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  const m = /^\s*(\d{1,3})[.):\-\s]+(.*)$/.exec(title);
  const num = m ? +m[1] : index;
  const rest = clean(m ? m[2] : title) || 'Hoofdstuk';
  return `${String(num).padStart(2, '0')} ${rest}`.slice(0, 80);
}

const NAME = /^p(\d{1,5})(?:-(\d{1,5}))?\.jpe?g$/i;
export const parseName = (name) => {
  const m = NAME.exec(name);
  return m ? { from: +m[1], to: m[2] ? +m[2] : +m[1] } : null;
};

/* ---------- Lezen en schrijven ---------- */

async function subdir(root, sub, create) {
  return sub ? root.getDirectoryHandle(sub, { create }) : root;
}

export async function writeFile(root, sub, name, blob) {
  const dir = await subdir(root, sub, true);
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(blob);
  await w.close();
}

export async function removeFile(root, sub, name) {
  try { await (await subdir(root, sub, false)).removeEntry(name); return true; }
  catch { return false; }
}

/** Alle foto's in de boekmap en de hoofdstukmappen eronder: [{ sub, name, from, to }]. */
export async function listPhotos(root) {
  const out = [];
  const scan = async (dir, sub) => {
    for await (const [name, h] of dir.entries()) {
      if (h.kind === 'directory' && !sub) await scan(h, name);
      else if (h.kind === 'file') { const p = parseName(name); if (p) out.push({ sub, name, ...p }); }
    }
  };
  await scan(root, '');
  return out.sort((a, b) => a.from - b.from || a.sub.localeCompare(b.sub));
}
