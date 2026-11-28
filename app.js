/* Boekscanner — scan een boek in delen, met voortgang per boek.
   Alles blijft lokaal op het toestel (IndexedDB). Geen build-stap nodig. */

import { ocrQueue } from './ocr-client.js';
import { shots, host, toBlob } from './koppel.js';
import { grayFromCanvas, findBookBox } from './scan.js';
import { findTextQuad, plan, warpRGBA, MIN_DEV } from './perspective.js';
import { figureRefs, removeFigureRef } from './figures.js';
import { figureStrip, editFigures, applyBoxes, boxesInText } from './figure-ui.js';
import { resolveFigures, makeZip, printMarkdown } from './export.js';
import { canUseFolders, getDir, chooseDir, forgetDir, access, fileName, chapterFolder, writeFile, removeFile, listPhotos } from './fotomap.js';

// Op de computer foto's minder verkleinen: 4K-opnames van de lamp blijven dan scherp genoeg.
if (!/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) ocrQueue.setMaxSide(4096);

const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const importInput = $('#import-file');

const LANGS = {
  nld: 'Nederlands',
  eng: 'Engels',
  'nld+eng': 'Nederlands + Engels',
};

/* ---------- Opslag (IndexedDB) ---------- */

const db = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('boekscanner', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        d.createObjectStore('books', { keyPath: 'id' });
        const pages = d.createObjectStore('pages', { keyPath: 'id' });
        pages.createIndex('bookId', 'bookId');
        d.createObjectStore('drafts', { keyPath: 'bookId' });
      };
      req.onsuccess = () => { this._db = req.result; resolve(this._db); };
      req.onerror = () => reject(req.error);
    });
  },
  async tx(store, mode, fn) {
    const d = await this.open();
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const s = t.objectStore(store);
      let result;
      const r = fn(s);
      if (r) r.onsuccess = () => { result = r.result; };
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  },
  get: (store, key) => db.tx(store, 'readonly', s => s.get(key)),
  all: (store) => db.tx(store, 'readonly', s => s.getAll()),
  put: (store, val) => db.tx(store, 'readwrite', s => s.put(val)),
  del: (store, key) => db.tx(store, 'readwrite', s => s.delete(key)),
  pagesOf: (bookId) => db.tx('pages', 'readonly', s => s.index('bookId').getAll(bookId)),
};

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pageId = (bookId, n) => `${bookId}:${n}`;

/* ---------- Hulpjes ---------- */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  t.classList.remove('show');
  void t.offsetWidth;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.classList.remove('show'); setTimeout(() => (t.hidden = true), 250); }, 2200);
}

function sheet({ title, body = '', actions = [] }) {
  return new Promise((resolve) => {
    const wrap = document.createElement('div');
    wrap.className = 'sheet-wrap';
    wrap.innerHTML = `
      <div class="sheet-backdrop" data-close></div>
      <div class="sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="sheet-grip"></div>
        ${title ? `<h2 class="sheet-title">${esc(title)}</h2>` : ''}
        ${body ? `<div class="sheet-body">${body}</div>` : ''}
        <div class="sheet-actions">
          ${actions.map((a, i) => `<button class="btn ${a.style || 'btn-quiet'}" data-i="${i}">${esc(a.label)}</button>`).join('')}
        </div>
      </div>`;
    document.body.appendChild(wrap);
    requestAnimationFrame(() => wrap.classList.add('open'));
    const close = (val) => {
      wrap.classList.remove('open');
      setTimeout(() => wrap.remove(), 260);
      resolve(val);
    };
    wrap.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) return close(null);
      const b = e.target.closest('[data-i]');
      if (!b) return;
      const a = actions[+b.dataset.i];
      const form = {};
      wrap.querySelectorAll('input, select, textarea').forEach(el => { if (el.name) form[el.name] = el.value; });
      if (a.onClick) a.onClick(form, close); else close({ action: a.value, form });
    });
    const first = wrap.querySelector('input');
    if (first) setTimeout(() => first.focus(), 280);
  });
}

async function confirmSheet(title, text, okLabel = 'Doorgaan', danger = false) {
  const r = await sheet({
    title,
    body: text ? `<p>${esc(text)}</p>` : '',
    actions: [
      { label: okLabel, value: 'ok', style: danger ? 'btn-danger' : 'btn-primary' },
      { label: 'Annuleren', value: 'cancel' },
    ],
  });
  return r?.action === 'ok';
}

/** Compacte weergave van paginanummers: [1,2,3,7,9,10] → "1–3, 7, 9–10" */
function ranges(nums) {
  const out = [];
  let start = null, prev = null;
  for (const n of nums) {
    if (start === null) { start = prev = n; continue; }
    if (n === prev + 1) { prev = n; continue; }
    out.push(start === prev ? `${start}` : `${start}–${prev}`);
    start = prev = n;
  }
  if (start !== null) out.push(start === prev ? `${start}` : `${start}–${prev}`);
  return out.join(', ');
}

function progressOf(book, pages) {
  const done = pages.map(p => p.pageNumber).sort((a, b) => a - b);
  const set = new Set(done);
  const first = Math.min(book.startPage || 1, done[0] ?? Infinity);
  const last = done[done.length - 1] ?? 0;
  const missing = [];
  for (let n = first; n < last; n++) if (!set.has(n)) missing.push(n);
  const total = book.totalPages ? book.totalPages - (book.startPage || 1) + 1 : null;
  return { done, set, missing, total, count: done.length };
}

function nextUnscanned(from, set, book) {
  let n = from;
  while (set.has(n)) n++;
  if (book.totalPages && n > book.totalPages) {
    // Achteraan klaar? Kijk dan of er gaten zijn.
    for (let m = book.startPage || 1; m <= book.totalPages; m++) if (!set.has(m)) return m;
    return book.totalPages;
  }
  return n;
}

function chapterFor(book, n) {
  let ch = null;
  for (const c of [...(book.chapters || [])].sort((a, b) => a.start - b.start)) if (c.start <= n) ch = c;
  return ch;
}

function chapterRanges(book) {
  const chs = [...(book.chapters || [])].sort((a, b) => a.start - b.start);
  return chs.map((c, i) => ({ ...c, end: chs[i + 1] ? chs[i + 1].start - 1 : (book.totalPages || Infinity) }));
}

/* ---------- iPhone: alleen camera ---------- */

// Op de iPhone is de Boekscanner alleen nog camera op de lamp; alles wordt op de computer bediend.
const PHONE = /iPhone|iPod|Android/i.test(navigator.userAgent);

async function viewPhone() {
  const n = (await db.all('books')).length;
  if (!n) { location.replace('lamp.html'); return; }
  // Oude boeken van vóór de lampopstelling: via een back-up naar de computer verhuizen.
  render(`
    <section class="view">
      <header class="top"><h1 class="wordmark">Boekscanner <span class="wordmark-ver">${esc(self.APP_VERSION || '')}</span></h1></header>
      <p class="lead">Deze iPhone is nu alleen nog camera op de lamp. Boeken, nakijken en exporteren doe je op je computer.</p>
      <p class="lead">Er ${n === 1 ? 'staat nog 1 boek' : `staan nog ${n} boeken`} op deze iPhone. Maak een back-up, zet het bestand in iCloud Drive en kies op je computer <strong>Back-up terugzetten</strong>.</p>
    </section>
    <footer class="dock">
      <a class="btn btn-quiet btn-block" href="#/backup">Back-up maken</a>
      <a class="btn btn-primary btn-block" href="lamp.html">Naar de camera</a>
    </footer>
  `);
}

/* ---------- Router ---------- */

function go(hash, replace = false) {
  if (replace) history.replaceState(null, '', hash);
  else if (location.hash !== hash) { location.hash = hash; return; }
  route();
// Opnames die nog niet herkend waren (bijvoorbeeld na herladen) alvast oppakken.
if (!PHONE) bg.kick();
}

let cleanup = null;
async function route() {
  if (cleanup) { try { cleanup(); } catch {} cleanup = null; }
  const parts = (location.hash.replace(/^#\/?/, '').split('?')[0] || '').split('/').filter(Boolean);
  window.scrollTo(0, 0);
  try {
    if (PHONE && parts[0] !== 'backup') return await viewPhone();
    if (!parts.length) return await viewHome();
    if (parts[0] === 'nieuw') return await viewBookForm();
    if (parts[0] === 'backup') return await viewBackup();
    if (parts[0] === 'boek' && parts[1]) {
      const id = parts[1];
      if (!parts[2]) return await viewBook(id);
      if (parts[2] === 'bewerk') return await viewBookForm(id);
      if (parts[2] === 'scan') return await viewReview(id);
      if (parts[2] === 'p' && parts[3]) return await viewPage(id, +parts[3]);
      if (parts[2] === 'export') return await viewExport(id);
      if (parts[2] === 'lamp') return await viewDesk(id);
    }
    go('#/', true);
  } catch (err) {
    console.error(err);
    app.innerHTML = `<section class="view"><p class="muted">Er ging iets mis: ${esc(err.message)}</p><a class="btn btn-quiet" href="#/">Terug</a></section>`;
  }
}
window.addEventListener('hashchange', route);

/** Groot scherm met muis (de Mac): actieknoppen niet onderaan het scherm, maar bovenin bij de titel. */
const WIDE = matchMedia('(min-width: 760px) and (pointer: fine)');

function render(html) {
  app.innerHTML = html;
  // Versienummer op elke pagina in de kopregel, naast de terugknop (het beginscherm heeft het al naast de naam).
  const top = app.querySelector('.top');
  if (top && !top.querySelector('.wordmark-ver')) {
    const v = document.createElement('span');
    v.className = 'top-ver';
    v.textContent = self.APP_VERSION || '';
    if (top.firstElementChild) top.firstElementChild.after(v); else top.append(v);
  }
  app.firstElementChild?.classList.add('enter');
  if (WIDE.matches) placeDock();
}

function placeDock() {
  const dock = app.querySelector(':scope > .dock'), view = app.querySelector(':scope > .view');
  if (!dock || !view) return;
  dock.classList.add('dock-inline');
  // Formulier: de knop hoort onder de velden, zoals gebruikelijk op de computer.
  if (dock.querySelector('[type=submit]')) { view.append(dock); return; }
  // Anders bovenin: onder de titel (en de regel eronder, zoals de taal van een boek).
  let at = view.querySelector(':scope > .h1') || view.querySelector(':scope > .top');
  if (at && at.classList.contains('h1') && at.nextElementSibling?.matches('p')) at = at.nextElementSibling;
  if (at) at.after(dock); else view.prepend(dock);
}

/* ---------- Weergaven ---------- */

async function viewHome() {
  const books = (await db.all('books')).sort((a, b) => b.updatedAt - a.updatedAt);
  const allPages = await db.all('pages');
  const drafts = await db.all('drafts');
  const byBook = {};
  for (const p of allPages) (byBook[p.bookId] ||= []).push(p);

  render(`
    <section class="view">
      <header class="top">
        <h1 class="wordmark">Boekscanner <span class="wordmark-ver">${esc(self.APP_VERSION || '')}</span></h1>
        <a class="icon-btn" href="#/backup" aria-label="Back-up en instellingen">${icon('more')}</a>
      </header>

      ${books.length ? `
        <ul class="books">
          ${books.map(b => {
            const pr = progressOf(b, byBook[b.id] || []);
            const pct = pr.total ? Math.min(100, Math.round((pr.count / pr.total) * 100)) : null;
            const hasDraft = drafts.some(d => d.bookId === b.id);
            return `
            <li>
              <a class="book-card" href="#/boek/${b.id}">
                <div class="book-spine" aria-hidden="true"></div>
                <div class="book-info">
                  <div class="book-title">${esc(b.title)}</div>
                  <div class="book-meta">
                    ${b.mode === 'foto' ? "Alleen foto's" : `${pr.count} ${pr.count === 1 ? 'pagina' : "pagina's"}${pr.total ? ` van ${pr.total}` : ''}`}
                    · verder bij p. ${b.nextPage}${hasDraft ? ' · <span class="accent">scan open</span>' : ''}
                  </div>
                  ${pct !== null ? `<div class="bar"><span style="width:${pct}%"></span></div>` : ''}
                </div>
                <span class="chev" aria-hidden="true">${icon('chev')}</span>
              </a>
            </li>`;
          }).join('')}
        </ul>` : `
        <div class="empty">
          <p class="empty-lead">Scan een boek in rustige stukken. De app onthoudt waar je bent.</p>
          <ol class="steps">
            <li><span>1</span>Maak een boek aan</li>
            <li><span>2</span>Scan met de iPhone op de lamp</li>
            <li><span>3</span>Controleer de tekst en ga door</li>
          </ol>
        </div>`}
    </section>
    <footer class="dock">
      <a class="btn btn-primary btn-block" href="#/nieuw">${icon('plus')} Nieuw boek</a>
    </footer>
  `);
}

async function viewBookForm(id) {
  const book = id ? await db.get('books', id) : null;
  const lang = book?.lang || 'nld';
  render(`
    <section class="view">
      <header class="top">
        <a class="back" href="${book ? `#/boek/${book.id}` : '#/'}">${icon('back')} ${book ? 'Boek' : 'Boeken'}</a>
      </header>
      <h1 class="h1">${book ? 'Boek bewerken' : 'Nieuw boek'}</h1>
      <form id="book-form" class="form" autocomplete="off">
        <label class="field">
          <span>Titel</span>
          <input name="title" required maxlength="120" placeholder="Bijv. Inleiding psychologie" value="${esc(book?.title || '')}">
        </label>
        <div class="row-2">
          <label class="field">
            <span>Begin bij pagina</span>
            <input name="startPage" type="number" inputmode="numeric" min="1" value="${book?.startPage || 1}">
          </label>
          <label class="field">
            <span>Tot en met <em>(optioneel)</em></span>
            <input name="totalPages" type="number" inputmode="numeric" min="1" placeholder="—" value="${book?.totalPages || ''}">
          </label>
        </div>
        <fieldset class="field">
          <span>Taal van de tekst</span>
          <div class="segmented">
            ${Object.entries(LANGS).map(([k, v]) => `
              <label><input type="radio" name="lang" value="${k}" ${k === lang ? 'checked' : ''}><span>${k === 'nld+eng' ? 'Beide' : v}</span></label>`).join('')}
          </div>
          <small class="hint">Kies "Beide" alleen als het nodig is; één taal herkent sneller.</small>
        </fieldset>
        <fieldset class="field">
          <span>Wat wil je met dit boek?</span>
          <div class="segmented segmented-2">
            <label><input type="radio" name="mode" value="tekst" ${book?.mode !== 'foto' ? 'checked' : ''}><span>Tekst herkennen</span></label>
            <label><input type="radio" name="mode" value="foto" ${book?.mode === 'foto' ? 'checked' : ''}><span>Alleen foto's</span></label>
          </div>
          <small class="hint">Bij "Alleen foto's" komt elke opname van de lamp als foto in een map op je computer, met het paginanummer in de naam. Werkt in Chrome.</small>
        </fieldset>
        <fieldset class="field" id="per-shot" ${book?.mode === 'foto' ? '' : 'hidden'}>
          <span>Eén foto bevat</span>
          <div class="segmented segmented-2">
            <label><input type="radio" name="perShot" value="2" ${(book?.perShot || 2) === 2 ? 'checked' : ''}><span>2 pagina's (open boek)</span></label>
            <label><input type="radio" name="perShot" value="1" ${book?.perShot === 1 ? 'checked' : ''}><span>1 pagina</span></label>
          </div>
        </fieldset>
      </form>
      ${book ? `<button class="btn btn-text-danger" data-act="delete-book">Boek verwijderen</button>` : ''}
    </section>
    <footer class="dock">
      <button class="btn btn-primary btn-block" form="book-form" type="submit">${book ? 'Opslaan' : 'Boek aanmaken'}</button>
    </footer>
  `);

  $('#book-form').addEventListener('change', (e) => {
    if (e.target.name === 'mode') $('#per-shot').hidden = e.target.value !== 'foto';
  });
  $('#book-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const mode = f.get('mode') === 'foto' ? 'foto' : 'tekst';
    const perShot = f.get('perShot') === '1' ? 1 : 2;
    const title = f.get('title').trim();
    if (!title) return;
    const startPage = Math.max(1, parseInt(f.get('startPage'), 10) || 1);
    let totalPages = parseInt(f.get('totalPages'), 10) || null;
    if (totalPages && totalPages < startPage) totalPages = null;
    const now = Date.now();
    if (book) {
      Object.assign(book, { title, startPage, totalPages, lang: f.get('lang'), mode, perShot, updatedAt: now });
      if (book.nextPage < startPage) book.nextPage = startPage;
      await db.put('books', book);
      go(`#/boek/${book.id}`);
    } else {
      const nb = { id: uid(), title, startPage, totalPages, lang: f.get('lang'), mode, perShot, nextPage: startPage, chapters: [], createdAt: now, updatedAt: now };
      await db.put('books', nb);
      if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
      go(`#/boek/${nb.id}`, true);
    }
  });

  if (book) $('[data-act="delete-book"]').addEventListener('click', async () => {
    if (!await confirmSheet('Boek verwijderen?', `“${book.title}” en alle gescande pagina's worden van dit toestel verwijderd.`, 'Verwijderen', true)) return;
    const pages = await db.pagesOf(book.id);
    for (const p of pages) await db.del('pages', p.id);
    for (const s of await inboxOf(book.id)) await shots.del(s.id);
    await db.del('drafts', book.id);
    await db.del('books', book.id);
    await forgetDir(book.id).catch(() => {});
    toast('Boek verwijderd');
    go('#/', true);
  });
}

async function viewBook(id) {
  const book = await db.get('books', id);
  if (!book) return go('#/', true);
  const inboxN = (await inboxOf(id)).length;
  const pages = (await db.pagesOf(id)).sort((a, b) => a.pageNumber - b.pageNumber);
  const draft = await db.get('drafts', id);
  const pr = progressOf(book, pages);
  const pct = pr.total ? Math.min(100, Math.round((pr.count / pr.total) * 100)) : null;
  const chs = chapterRanges(book);
  const finished = pr.total && pr.count >= pr.total;
  const isFoto = book.mode === 'foto';
  let fotoInfo = '';
  if (isFoto) {
    const handle = canUseFolders() ? await getDir(id).catch(() => null) : null;
    const pend = (await pendingFotos(id)).length;
    let n = null;
    if (handle && await access(handle) === 'granted') { try { n = (await listPhotos(handle)).length; } catch {} }
    fotoInfo = `
      <div class="progress">
        <div class="progress-num"><strong>${n ?? '–'}</strong></div>
        <div class="progress-label">${n == null ? (handle ? `foto's in map ${esc(handle.name)} (open de map bij Foto's maken)` : "nog geen map gekozen")
          : `${n === 1 ? 'foto' : "foto's"} in map ${esc(handle.name)}`}${pend ? ` · ${pend} nog op te slaan` : ''}</div>
      </div>`;
  }

  render(`
    <section class="view">
      <header class="top">
        <a class="back" href="#/">${icon('back')} Boeken</a>
        <a class="icon-btn" href="#/boek/${id}/bewerk" aria-label="Boek bewerken">${icon('edit')}</a>
      </header>

      <h1 class="h1 book-h1">${esc(book.title)}</h1>
      <p class="muted small">${isFoto ? `Alleen foto's · ${book.perShot === 1 ? '1 pagina' : "2 pagina's"} per foto` : LANGS[book.lang]}${book.totalPages ? ` · p. ${book.startPage || 1}–${book.totalPages}` : ''}</p>

      ${isFoto ? fotoInfo : `<div class="progress">
        <div class="progress-num"><strong>${pr.count}</strong>${pr.total ? `<span> / ${pr.total}</span>` : ''}</div>
        <div class="progress-label">${pr.count === 1 ? 'pagina gescand' : "pagina's gescand"}${pct !== null ? ` · ${pct}%` : ''}</div>
        ${pct !== null ? `<div class="bar bar-lg"><span style="width:${pct}%"></span></div>` : ''}
        ${pr.missing.length ? `<p class="missing">Nog niet gescand: <button class="link" data-act="goto-missing" data-n="${pr.missing[0]}">${esc(ranges(pr.missing))}</button></p>` : ''}
      </div>`}

      ${draft ? `
        <a class="notice" href="#/boek/${id}/scan">
          <span class="dot"></span>
          <span>Scan van p. ${draft.pageNumber} is nog niet opgeslagen</span>
          <span class="chev">${icon('chev')}</span>
        </a>` : ''}

      ${inboxN && !isFoto ? `
        <a class="notice" href="#/boek/${id}/lamp">
          <span class="dot"></span>
          <span>${inboxN} ${inboxN === 1 ? 'opname' : 'opnames'} van de lamp om na te kijken</span>
          <span class="chev">${icon('chev')}</span>
        </a>` : ''}

      <div class="next">
        <span class="muted small">Volgende pagina</span>
        <div class="stepper">
          <button class="step" data-act="next-dec" aria-label="Eén pagina terug">−</button>
          <button class="step-val" data-act="next-set" aria-label="Paginanummer kiezen">p. ${book.nextPage}</button>
          <button class="step" data-act="next-inc" aria-label="Eén pagina verder">+</button>
        </div>
      </div>

      <section class="block">
        <div class="block-head">
          <h2>Hoofdstukken</h2>
          <button class="link" data-act="add-chapter">${icon('plus')} Toevoegen</button>
        </div>
        ${chs.length && isFoto ? `<ul class="list">
          ${chs.map(c => `<li class="list-row">
              <button class="list-main" data-act="chapter" data-cid="${c.id}">
                <span class="list-title">${esc(c.title)}</span>
                <span class="list-sub">p. ${c.start}${isFinite(c.end) ? `–${c.end}` : ' en verder'}${c.folder ? ` · map ${esc(c.folder)}` : ''}</span>
              </button>
            </li>`).join('')}
        </ul>` : chs.length ? `<ul class="list">
          ${chs.map(c => {
            const n = pr.done.filter(x => x >= c.start && x <= c.end).length;
            const size = isFinite(c.end) ? c.end - c.start + 1 : null;
            return `<li class="list-row">
              <button class="list-main" data-act="chapter" data-cid="${c.id}">
                <span class="list-title">${esc(c.title)}</span>
                <span class="list-sub">p. ${c.start}${isFinite(c.end) ? `–${c.end}` : ' en verder'} · ${n}${size ? `/${size}` : ''} gescand</span>
              </button>
            </li>`;
          }).join('')}
        </ul>` : `<p class="muted small pad">${isFoto ? "Optioneel. Elk hoofdstuk krijgt een eigen map met foto's." : 'Optioneel. Markeer waar een hoofdstuk begint om per hoofdstuk te exporteren.'}</p>`}
      </section>

      ${isFoto ? '' : `<section class="block">
        <div class="block-head">
          <h2>Pagina's</h2>
          ${pages.length ? `<a class="link" href="#/boek/${id}/export">${icon('share')} Exporteren</a>` : ''}
        </div>
        ${pages.length ? `<ul class="list">
          ${pages.map(p => `<li class="list-row">
            <a class="list-main" href="#/boek/${id}/p/${p.pageNumber}">
              <span class="pnum">${p.pageNumber}</span>
              <span class="excerpt">${esc((p.text || '').slice(0, 90)) || '<em>leeg</em>'}</span>
            </a>
          </li>`).join('')}
        </ul>` : `<p class="muted small pad">Nog niets gescand. Leg het boek open onder de lamp en kies <strong>Scannen met de lamp</strong>.</p>`}
      </section>`}
    </section>

    <footer class="dock">
      ${draft ? `<a class="btn btn-primary btn-block" href="#/boek/${id}/scan">Scan van p. ${draft.pageNumber} afronden</a>`
        : `<a class="btn btn-primary btn-block" href="#/boek/${id}/lamp">${icon('camera')} ${isFoto ? "Foto's maken met de lamp" : 'Scannen met de lamp'}</a>`}
    </footer>
  `);

  const setNext = async (n) => {
    book.nextPage = Math.max(1, n);
    book.updatedAt = Date.now();
    await db.put('books', book);
    $('[data-act="next-set"]').textContent = `p. ${book.nextPage}`;
  };

  app.addEventListener('click', onClick);
  cleanup = () => app.removeEventListener('click', onClick);

  async function onClick(e) {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    if (act === 'next-inc') return setNext(book.nextPage + 1);
    if (act === 'next-dec') return setNext(book.nextPage - 1);
    if (act === 'goto-missing') { await setNext(+el.dataset.n); toast(`Volgende pagina: ${el.dataset.n}`); return; }
    if (act === 'next-set') {
      const r = await sheet({
        title: 'Verder bij pagina',
        body: `<label class="field"><input name="n" type="number" inputmode="numeric" min="1" value="${book.nextPage}"></label>`,
        actions: [{ label: 'Instellen', value: 'ok', style: 'btn-primary' }, { label: 'Annuleren', value: 'x' }],
      });
      if (r?.action === 'ok' && +r.form.n > 0) setNext(+r.form.n);
      return;
    }
    if (act === 'add-chapter' || act === 'chapter') {
      const c = act === 'chapter' ? book.chapters.find(x => x.id === el.dataset.cid) : null;
      const r = await sheet({
        title: c ? 'Hoofdstuk' : 'Nieuw hoofdstuk',
        body: `
          <label class="field"><span>Naam</span><input name="title" maxlength="100" placeholder="Bijv. 3. Geheugen" value="${esc(c?.title || '')}"></label>
          <label class="field"><span>Begint op pagina</span><input name="start" type="number" inputmode="numeric" min="1" value="${c?.start || book.nextPage}"></label>`,
        actions: [
          { label: 'Opslaan', value: 'ok', style: 'btn-primary' },
          ...(c ? [{ label: 'Exporteer dit hoofdstuk', value: 'export' }, { label: 'Verwijderen', value: 'del', style: 'btn-text-danger' }] : []),
          { label: 'Annuleren', value: 'x' },
        ],
      });
      if (!r) return;
      if (r.action === 'export') return go(`#/boek/${id}/export?h=${c.id}`);
      if (r.action === 'del') { book.chapters = book.chapters.filter(x => x !== c); }
      else if (r.action === 'ok') {
        const title = (r.form.title || '').trim() || `Hoofdstuk ${book.chapters.length + 1}`;
        const start = Math.max(1, parseInt(r.form.start, 10) || 1);
        if (c) Object.assign(c, { title, start }); else book.chapters.push({ id: uid(), title, start });
      } else return;
      book.updatedAt = Date.now();
      await db.put('books', book);
      route();
// Opnames die nog niet herkend waren (bijvoorbeeld na herladen) alvast oppakken.
if (!PHONE) bg.kick();
    }
  }
}

/** Beoordelen van een verse scan (concept). */
async function viewReview(id) {
  const book = await db.get('books', id);
  const draft = await db.get('drafts', id);
  if (!book) return go('#/', true);
  if (!draft) return go(`#/boek/${id}`, true);

  const scanned = new Set((await db.pagesOf(id)).map(p => p.pageNumber));
  const urls = [];
  const urlOf = (blob) => { const u = URL.createObjectURL(blob); urls.push(u); return u; };
  let alive = true;
  let off = () => {};
  cleanup = () => { alive = false; off(); urls.forEach(u => URL.revokeObjectURL(u)); };
  // Opname van de lamp: terug naar de lijst met opnames, daar kies je ook een andere opname.
  const back = draft.fromLamp ? { href: `#/boek/${id}/lamp`, label: 'Opnames' } : { href: `#/boek/${id}`, label: book.title };

  render(`
    <section class="view view-review">
      <header class="top">
        <a class="back" href="${back.href}">${icon('back')} ${esc(back.label)}</a>
        <button class="icon-btn" data-act="discard" aria-label="Scan weggooien">${icon('trash')}</button>
      </header>

      <div class="review-head">
        <div class="stepper">
          <button class="step" data-act="pn-dec" aria-label="Paginanummer omlaag">−</button>
          <span class="step-val" id="pn">p. ${draft.pageNumber}</span>
          <button class="step" data-act="pn-inc" aria-label="Paginanummer omhoog">+</button>
        </div>
        <span class="muted small" id="chap">${esc(chapterFor(book, draft.pageNumber)?.title || '')}</span>
      </div>

      <figure class="photo" id="photo">
        <img src="${urlOf(draft.image)}" alt="Foto van pagina ${draft.pageNumber}">
        <div class="photo-tools">
          <button class="chip" data-act="rotate">${icon('rotate')} Draaien</button>
          <button class="chip" data-act="retake">${icon('camera')} Opnieuw</button>
        </div>
      </figure>

      <div class="ocr-status" id="status" hidden>
        <div class="bar"><span id="ocr-bar" style="width:0%"></span></div>
        <p class="muted small" id="ocr-label">Tekst herkennen…</p>
      </div>

      <label class="text-wrap" id="text-wrap" hidden>
        <span class="page-label" id="pl1" hidden></span>
        <span class="sr-only">Herkende tekst</span>
        <textarea id="text" spellcheck="true" lang="${book.lang === 'eng' ? 'en' : 'nl'}"></textarea>
      </label>
      <div id="figs0"></div>
      <label class="text-wrap" id="text-wrap2" hidden>
        <span class="page-label" id="pl2"></span>
        <textarea id="text2" spellcheck="true" lang="${book.lang === 'eng' ? 'en' : 'nl'}"></textarea>
      </label>
      <div id="figs1"></div>
      <button class="chip" data-act="unsplit" id="unsplit" hidden>Toch één pagina</button>
      <p class="muted small" id="conf"></p>
    </section>

    <footer class="dock dock-2">
      <button class="btn btn-quiet" data-act="save" disabled>Opslaan</button>
      <button class="btn btn-primary" data-act="save-next" disabled>Opslaan &amp; volgende</button>
    </footer>
  `);

  const ta = $('#text');
  const ta2 = $('#text2');
  const status = $('#status');
  const bar = $('#ocr-bar'), label = $('#ocr-label');
  const setPhoto = (blob) => { $('#photo img').src = urlOf(blob); };
  // Open boek op de foto: de tekst staat in twee vakken en wordt als twee pagina's opgeslagen.
  const isSpread = () => draft.text2 != null;
  const pageLabels = () => {
    $('#pl1').textContent = `Pagina ${draft.pageNumber}`;
    $('#pl2').textContent = `Pagina ${draft.pageNumber + 1}`;
  };
  const setButtons = (on) => app.querySelectorAll('[data-act="save"], [data-act="save-next"], [data-act="rotate"], [data-act="unsplit"]').forEach(b => (b.disabled = !on));

  const showText = (t) => {
    status.hidden = true;
    $('#text-wrap').hidden = false;
    ta.value = t;
    const two = isSpread();
    $('#pl1').hidden = !two;
    $('#text-wrap2').hidden = !two;
    $('#unsplit').hidden = !two;
    if (two) { ta2.value = draft.text2; pageLabels(); }
    autosize();
    showFigs();
    setButtons(true);
  };
  // Beelden onder elk tekstvak (miniaturen, weghalen, kaders aanpassen).
  const showFigs = () => {
    const two = isSpread();
    $('#figs0').innerHTML = draft.figs ? figureStrip(ta.value, draft.figs[0]?.figures, urlOf, { page: 0, editable: !!draft.figs[0]?.scan }) : '';
    $('#figs1').innerHTML = two && draft.figs?.[1] ? figureStrip(ta2.value, draft.figs[1].figures, urlOf, { page: 1, editable: !!draft.figs[1].scan }) : '';
  };
  const grow = (el) => { el.style.height = 'auto'; el.style.height = Math.max(220, el.scrollHeight + 2) + 'px'; };
  const autosize = () => { grow(ta); if (isSpread()) grow(ta2); };
  // Tekst bewaren: alleen het veld zelf bijwerken in de opgeslagen versie (niet het hele concept),
  // zodat een herkenning die intussen klaar is niet wordt overschreven.
  const keep = (field, el) => {
    clearTimeout(el._t);
    el._t = setTimeout(async () => {
      el._t = null;
      draft[field] = el.value;
      const d = await db.get('drafts', id);
      if (d && d.createdAt === draft.createdAt) { d[field] = el.value; await db.put('drafts', d); }
      if (alive) showFigs();
    }, 400);
  };
  ta.addEventListener('input', () => { grow(ta); keep('text', ta); });
  ta2.addEventListener('input', () => { grow(ta2); keep('text2', ta2); });

  const showConf = () => {
    if (draft.confidence == null) return;
    const c = draft.confidence;
    $('#conf').textContent = !draft.text && !draft.text2 ? 'Geen tekst gevonden. Probeer draaien of neem de pagina opnieuw op met meer licht.'
      : c >= 85 ? `Herkenning ${c}% zeker`
      : c >= 60 ? `Herkenning ${c}% zeker. Controleer de tekst goed.`
      : `Herkenning ${c}% zeker. Probeer een nieuwe opname: recht van boven, met meer licht.`;
  };
  const showBusy = (text, pct = null) => {
    setButtons(false);
    $('#text-wrap').hidden = true; $('#text-wrap2').hidden = true; $('#unsplit').hidden = true;
    $('#figs0').innerHTML = ''; $('#figs1').innerHTML = '';
    $('#conf').textContent = '';
    status.hidden = false;
    bar.style.width = (pct ?? 0) + '%';
    label.textContent = text;
  };
  const progressText = (pct) => `Tekst herkennen… ${pct}%`;

  /** Het concept is klaar (of mislukt): opnieuw inlezen en tonen. */
  const reload = async () => {
    const d = await db.get('drafts', id);
    if (!alive || !d || d.createdAt !== draft.createdAt) return;
    Object.assign(draft, d);
    setPhoto(draft.image);
    if (draft.text == null) { label.textContent = 'Herkennen mislukt.'; showText(''); $('#conf').textContent = 'Herkennen mislukt. Probeer Draaien, of neem de pagina opnieuw op.'; return; }
    showText(draft.text);
    showConf();
  };

  /** Op de herkenning wachten die al loopt (op de achtergrond of eerder vanuit dit scherm). */
  function follow() {
    const job = jobFor(id, draft);
    if (!job) return false;
    showBusy(job.pct ? progressText(job.pct) : 'Wacht op de herkenning…', job.pct);
    off();
    off = bus.on((ev) => {
      if (!alive || ev.key !== job.key) return;
      if (ev.type === 'progress') { bar.style.width = ev.pct + '%'; label.textContent = progressText(ev.pct); }
      if (ev.type === 'done') { off(); reload(); }
    });
    return true;
  }

  function startOcr() {
    recognizeDraft(id, book.lang, draft);
    follow();
  }

  if (draft.text != null) { showText(draft.text); showConf(); }
  else if (!follow()) startOcr();

  const setPn = async (n) => {
    draft.pageNumber = Math.max(1, n);
    $('#pn').textContent = `p. ${draft.pageNumber}`;
    $('#chap').textContent = chapterFor(book, draft.pageNumber)?.title || '';
    if (isSpread()) pageLabels();
    const d = await db.get('drafts', id);
    if (d && d.createdAt === draft.createdAt) { d.pageNumber = draft.pageNumber; await db.put('drafts', d); }
  };

  async function save() {
    draft.text = ta.value;
    const texts = [draft.text];
    if (isSpread()) { draft.text2 = ta2.value; texts.push(draft.text2); }
    const thumb = await ocrQueue.resize(draft.image, 1100, 0.72);
    for (let i = 0; i < texts.length; i++) {
      const n = draft.pageNumber + i, id_ = pageId(id, n);
      const old = await db.get('pages', id_);
      const fg = draft.figs?.[i];
      const used = new Set(figureRefs(texts[i]).map(r => r.n));
      await db.put('pages', {
        id: id_, bookId: id, pageNumber: n,
        text: texts[i].trim(), confidence: draft.confidence ?? null,
        image: thumb, savedAt: Date.now(), createdAt: old?.createdAt || Date.now(),
        figures: (fg?.figures || []).filter(f => used.has(f.n)), scan: fg?.scan || null,
      });
    }
    await db.del('drafts', id);
    const pages = await db.pagesOf(id);
    const set = new Set(pages.map(p => p.pageNumber));
    book.nextPage = nextUnscanned(draft.pageNumber + texts.length, set, book);
    book.updatedAt = Date.now();
    await db.put('books', book);
  }

  let saving = false;
  const onClick = async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    const act = el.dataset.act;
    if (act === 'pn-inc') return setPn(draft.pageNumber + 1);
    if (act === 'pn-dec') return setPn(draft.pageNumber - 1);
    if (act === 'unsplit') {
      // Beelden van de tweede pagina doornummeren, zodat de verwijzingen uniek blijven.
      let t2 = ta2.value;
      if (draft.figs?.length === 2) {
        const off = Math.max(0, ...(draft.figs[0].figures || []).map(f => f.n));
        t2 = t2.replace(/\]\(#beeld-(\d+)\)/g, (m, k) => `](#beeld-${+k + off})`);
        draft.figs = [{ scan: null, text: null, figures: [...(draft.figs[0].figures || []), ...(draft.figs[1].figures || []).map(f => ({ ...f, n: f.n + off }))] }];
      }
      draft.text = [ta.value, t2].filter(t => t.trim()).join('\n\n');
      draft.text2 = null;
      await db.put('drafts', draft);
      return showText(draft.text);
    }
    if (act === 'rotate') {
      showBusy('Foto draaien…');
      clearTimeout(ta._t); clearTimeout(ta2._t);
      const d = await db.get('drafts', id);
      if (!d || d.createdAt !== draft.createdAt) return;
      d.image = await ocrQueue.resize(d.image, ocrQueue.maxSide, 0.92, 90);
      d.text = null; d.text2 = null; d.confidence = null; d.figs = null;
      await db.put('drafts', d);
      Object.assign(draft, d);
      if (!alive) return;
      setPhoto(draft.image);
      return startOcr();
    }
    if (act === 'fig-del') {
      const el2 = +el.dataset.page ? ta2 : ta;
      el2.value = removeFigureRef(el2.value, +el.dataset.n);
      grow(el2); keep(+el.dataset.page ? 'text2' : 'text', el2);
      return showFigs();
    }
    if (act === 'fig-edit') {
      const i = +el.dataset.page, el2 = i ? ta2 : ta, fg = draft.figs?.[i];
      if (!fg?.scan) return toast('Kaders aanpassen kan alleen direct na het herkennen');
      const list = await editFigures(fg.scan, boxesInText(el2.value, fg.figures));
      if (!list || !alive) return;
      clearTimeout(ta._t); clearTimeout(ta2._t);
      if (el2.value === fg.text) {
        // Tekst nog niet aangepast: opnieuw herkennen met deze kaders. Dan verdwijnen ook de woorden
        // uit de beelden uit de tekst, en wordt het bijschrift gevonden.
        const figures = draft.figs.map((g, j) => (j === i ? list.map(b => b.box) : boxesInText(j ? ta2.value : ta.value, g.figures).map(b => b.box)));
        const d = await db.get('drafts', id);
        if (!d || d.createdAt !== draft.createdAt) return;
        recognizeDraft(id, book.lang, draft, figures);
        return follow();
      }
      // Tekst al aangepast: die laten staan en alleen de beelden bijwerken.
      const r = await applyBoxes(el2.value, fg.figures, fg.scan, list);
      el2.value = r.text; grow(el2);
      draft.figs[i] = { ...fg, figures: r.figures };
      draft[i ? 'text2' : 'text'] = r.text;
      const d = await db.get('drafts', id);
      if (d && d.createdAt === draft.createdAt) { d.figs = draft.figs; d[i ? 'text2' : 'text'] = r.text; await db.put('drafts', d); }
      return showFigs();
    }
    if (act === 'retake') {
      book.nextPage = draft.pageNumber;
      await Promise.all([db.del('drafts', id), db.put('books', book)]);
      toast('Leg de pagina terug en neem hem opnieuw op');
      return go(`#/boek/${id}/lamp`);
    }
    if (act === 'discard') {
      if (!await confirmSheet('Scan weggooien?', 'De foto en de herkende tekst worden niet bewaard.', 'Weggooien', true)) return;
      await db.del('drafts', id);
      return go(back.href);
    }
    if ((act === 'save' || act === 'save-next') && !saving) {
      const next = act === 'save-next';
      const taken = [draft.pageNumber, ...(isSpread() ? [draft.pageNumber + 1] : [])].filter(n => scanned.has(n));
      if (taken.length) {
        const title = taken.length > 1 ? `Pagina ${taken[0]} en ${taken[1]} bestaan al` : `Pagina ${taken[0]} bestaat al`;
        if (!await confirmSheet(title, 'De eerder opgeslagen tekst wordt vervangen.', 'Vervangen')) return;
      }
      saving = true;
      setButtons(false);
      clearTimeout(ta._t); clearTimeout(ta2._t);
      try { await save(); } catch (err) { console.error(err); saving = false; setButtons(true); return toast('Opslaan mislukt'); }
      toast(isSpread() ? `Pagina ${draft.pageNumber} en ${draft.pageNumber + 1} opgeslagen` : `Pagina ${draft.pageNumber} opgeslagen`);
      // Na opslaan meteen de volgende opname van de lamp nakijken, anders terug naar het bureau.
      if (next && await takeFromInbox(id)) return go(`#/boek/${id}/scan`, true);
      return go(`#/boek/${id}/lamp`, true);
    }
  };
  app.addEventListener('click', onClick);
  const prevCleanup = cleanup;
  cleanup = () => {
    prevCleanup(); app.removeEventListener('click', onClick);
    // Nog niet bewaarde tekst toch bewaren.
    if (ta._t) { clearTimeout(ta._t); keepNow('text', ta.value); }
    if (ta2._t) { clearTimeout(ta2._t); keepNow('text2', ta2.value); }
  };
  const keepNow = async (field, value) => {
    const d = await db.get('drafts', id);
    if (d && d.createdAt === draft.createdAt) { d[field] = value; await db.put('drafts', d); }
  };
}

/* ---------- Herkenning op de achtergrond ---------- */

/** Berichten over lopende herkenningen: { key, type: 'start' | 'progress' | 'done', pct }. */
const bus = {
  fns: new Set(),
  on(f) { this.fns.add(f); return () => this.fns.delete(f); },
  emit(ev) { for (const f of [...this.fns]) { try { f(ev); } catch (err) { console.error(err); } } },
};
/** Herkenningen die nu lopen of in de wachtrij staan, op sleutel ('shot:<id>' of 'draft:<boek>:<n>'). */
const activeJobs = new Map();
const progressOf_ = (key) => (m) => {
  if (m.status !== 'recognizing text') return;
  const job = activeJobs.get(key);
  const pct = Math.round(m.progress * 100);
  if (!job || job.pct === pct) return;
  job.pct = pct;
  bus.emit({ key, type: 'progress', pct });
};

/** De herkenning die bij een concept hoort, als die nog loopt. */
const jobFor = (bookId, draft) => (draft.job && activeJobs.get(draft.job)) || null;

/** Velden van een herkenningsresultaat, zoals ze in een opname of concept staan. */
const resultFields = (res) => ({
  confidence: res.confidence,
  text: res.pages && res.pages.length === 2 ? res.pages[0].text : res.text,
  text2: res.pages && res.pages.length === 2 ? res.pages[1].text : null,
  turned: res.image || null,
  deg: res.rotated || 0,
  // Per pagina: de rechtgezette pagina (om kaders aan te passen), de beelden en de herkende tekst.
  figs: (res.pages || []).map(p => ({ scan: p.scan || null, figures: p.figures || [], text: p.text })),
});

/** Herkent het concept van een boek opnieuw (met voorrang: je zit erop te wachten). */
function recognizeDraft(bookId, lang, draft, figures = null) {
  const key = `draft:${bookId}:${uid()}`;
  draft.job = key;
  activeJobs.set(key, { key, pct: 0 });
  (async () => {
    let res = null;
    try {
      const d = await db.get('drafts', bookId);
      if (d && d.createdAt === draft.createdAt) {
        d.job = key; d.text = null; d.text2 = null;
        await db.put('drafts', d);
        // De rug van het boek geldt voor de foto zoals de iPhone hem stuurde, niet voor een gedraaide.
        const sp = d.fromLamp && !d.turned && !d.rotate ? (await db.get('books', bookId))?.spine : null;
        res = await ocrQueue.recognize(d.image, lang, { priority: 1, onProgress: progressOf_(key), figures, spine: sp?.x ?? null, spineHand: !!sp?.hand });
      }
    } catch (err) { console.error(err); }
    const cur = await db.get('drafts', bookId);
    if (cur && cur.job === key) {
      if (res) { const f = resultFields(res); Object.assign(cur, { text: f.text, text2: f.text2, confidence: f.confidence, image: f.turned || cur.image, figs: f.figs, turned: cur.turned || !!f.turned }); }
      cur.job = null;
      await db.put('drafts', cur);
    }
    activeJobs.delete(key);
    bus.emit({ key, type: 'done' });
  })();
}

/** Past een opname aan binnen één transactie (geen botsing met ander werk aan dezelfde opname). */
function patchShot(id, fn) {
  return shots.run('readwrite', (s) => {
    const r = s.get(id);
    r.onsuccess = () => { if (r.result) { fn(r.result); s.put(r.result); } };
    return r;
  });
}

/** Kleine voorbeeldfoto voor de lijst, zodat die niet steeds 4K-foto's hoeft te tekenen. */
async function addThumb(id) {
  const s = await shots.get(id);
  if (!s || s.thumb) return;
  try {
    const thumb = await ocrQueue.resize(s.image, 360, 0.75);
    await patchShot(id, (x) => { x.thumb = thumb; });
    bus.emit({ key: `shot:${id}`, type: 'thumb' });
  } catch (err) { console.error(err); }
}

/** Hoe het live beeld gedraaid wordt: vanzelf uit de herkende opnames, of met de hand (onthouden). */
const lampTurn = {
  state: (() => { try { return JSON.parse(localStorage.getItem('boekscanner-lampdraai')) || { deg: 0, manual: false }; } catch { return { deg: 0, manual: false }; } })(),
  set(deg, manual) {
    this.state = { deg: ((deg % 360) + 360) % 360, manual: manual || this.state.manual };
    localStorage.setItem('boekscanner-lampdraai', JSON.stringify(this.state));
    bus.emit({ key: 'turn', type: 'turn' });
  },
  auto(deg) { if (!this.state.manual && deg !== this.state.deg) this.set(deg, false); },
};

/**
 * Herkent alle opnames van de lamp één voor één, los van welk scherm open is.
 * Zo staat de tekst al klaar als je gaat nakijken, en blijft de app klikbaar.
 */
const bg = {
  running: false,
  current: null,
  async kick() {
    if (PHONE || this.running) return;
    this.running = true;
    try {
      for (;;) {
        const s = (await shots.all()).filter(x => x.bookId && (x.status === 'new' || x.status === 'busy')).sort((a, b) => a.id - b.id)[0];
        if (!s) break;
        await this.process(s);
      }
    } catch (err) { console.error(err); }
    finally { this.running = false; this.current = null; }
  },
  async process(s) {
    const key = `shot:${s.id}`;
    const book = await db.get('books', s.bookId);
    if (!book) { await shots.del(s.id); return; }
    await patchShot(s.id, (x) => { x.status = 'busy'; });
    this.current = s.id;
    activeJobs.set(key, { key, pct: 0 });
    bus.emit({ key, type: 'start' });
    let res = null;
    // De rug van dit boek (door jou aangewezen of uit eerdere opnames): de iPhone hangt vast, dus
    // de rug ligt bij elke opname ongeveer op dezelfde plek.
    try { res = await ocrQueue.recognize(s.image, book.lang, { onProgress: progressOf_(key), spine: book.spine?.x ?? null, spineHand: !!book.spine?.hand }); }
    catch (err) { console.error(err); }
    if (res && res.spine != null) await noteSpine(s.bookId, res.spine);
    const done = () => { activeJobs.delete(key); this.current = null; bus.emit({ key, type: 'done' }); };
    const f = res && resultFields(res);
    if (!await shots.get(s.id)) {
      // Intussen geopend in het nakijkscherm: het resultaat hoort nu bij het concept.
      const d = await db.get('drafts', s.bookId);
      if (d && d.job === key) {
        if (f) Object.assign(d, { text: f.text, text2: f.text2, confidence: f.confidence, image: f.turned || d.image, figs: f.figs });
        d.job = null;
        await db.put('drafts', d);
      }
      return done();
    }
    if (!f) { await patchShot(s.id, (x) => { x.status = 'error'; }); return done(); }
    // Dezelfde pagina's als de vorige opname (niet omgeslagen)? Dan niet nog eens nakijken.
    if (overlap([f.text, f.text2].filter(Boolean).join('\n'), await previousText(s.bookId, s.id)) >= 0.7) {
      await shots.del(s.id);
      toast('Dubbele opname weggelaten: dezelfde pagina\'s als de vorige');
      return done();
    }
    await patchShot(s.id, (x) => Object.assign(x, { status: 'done', confidence: f.confidence, rotated: f.turned, text: f.text, text2: f.text2, figs: f.figs }));
    if (f.confidence >= 60) lampTurn.auto(f.deg);
    done();
  },
};

/** Onthoudt waar de rug gevonden is, zolang je hem niet zelf hebt aangewezen. */
async function noteSpine(bookId, x) {
  const b = await db.get('books', bookId);
  if (!b || b.spine?.hand) return;
  if (b.spine && Math.abs(b.spine.x - x) < 0.003) return;
  b.spine = { x, hand: false };
  await db.put('books', b);
  bus.emit({ key: `spine:${bookId}`, type: 'spine' });
}

/** Opnames van de lamp die bij dit boek horen, op volgorde van opname. */
async function inboxOf(bookId) {
  return (await shots.all()).filter(s => s.bookId === bookId).sort((a, b) => a.id - b.id);
}

/** Woorden (vanaf 4 letters) van een tekst, om opnames met elkaar te vergelijken. */
const wordSet = (t) => new Set(((t || '').toLowerCase().match(/\p{L}{4,}/gu) || []));

/** Hoeveel van de woorden van de kleinste tekst ook in de andere staan (0–1). */
function overlap(a, b) {
  const A = wordSet(a), B = wordSet(b);
  if (Math.min(A.size, B.size) < 15) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
}

/**
 * Tekst van de vorige opname: de opname ervoor in de lijst, anders wat nu nagekeken wordt,
 * anders de laatst opgeslagen pagina's. Om dubbele opnames (zelfde pagina's, niet omgeslagen) te vinden.
 */
async function previousText(bookId, shotId) {
  const before = (await inboxOf(bookId)).filter(s => s.id < shotId && s.status === 'done').pop();
  if (before) return [before.text, before.text2].filter(Boolean).join('\n');
  const draft = await db.get('drafts', bookId);
  if (draft && draft.text) return [draft.text, draft.text2].filter(Boolean).join('\n');
  const pages = (await db.pagesOf(bookId)).filter(p => p.savedAt).sort((x, y) => y.savedAt - x.savedAt);
  if (!pages.length) return '';
  return pages.filter(p => pages[0].savedAt - p.savedAt < 2000).map(p => p.text).join('\n');
}

/**
 * Welke pagina('s) elke opname waarschijnlijk is: vanaf de volgende pagina van het boek,
 * twee per opname van een open boek. Nog niet herkend? Dan zoals de meeste andere opnames.
 */
function pagesFor(book, items, draft) {
  const known = items.filter(s => s.status === 'done').map(s => (s.text2 != null ? 2 : 1));
  const guess = known.length ? (known.filter(k => k === 2).length * 2 >= known.length ? 2 : 1) : 2;
  const size = (s) => (s.status === 'done' || s.text != null ? (s.text2 != null ? 2 : 1) : guess);
  // Het concept dat open staat telt mee op zijn plek in de volgorde, met het paginanummer dat het nu heeft.
  const list = [...items];
  if (draft && draft.shotId) list.push({ ...draft, id: draft.shotId, isDraft: true });
  list.sort((a, b) => a.id - b.id);
  let p = book.nextPage;
  const out = new Map();
  for (const s of list) {
    if (s.isDraft) { p = draft.pageNumber + size(s); continue; }
    const k = size(s);
    out.set(s.id, { from: p, n: k });
    p += k;
  }
  return out;
}

/** Zet een opname van de lamp klaar als concept (de oudste, of een bepaalde), zodat hij in het nakijkscherm opent. */
async function takeFromInbox(bookId, shotId = null) {
  const book = await db.get('books', bookId);
  const items = await inboxOf(bookId);
  const s = shotId ? items.find(x => x.id === shotId) : items[0];
  if (!book || !s) return false;
  const done = s.status === 'done';
  const key = `shot:${s.id}`;
  const at = pagesFor(book, items, await db.get('drafts', bookId)).get(s.id);
  await db.put('drafts', {
    bookId, pageNumber: at ? at.from : book.nextPage,
    image: (done && s.rotated) || s.image, thumb: s.thumb || null,
    text: done ? s.text : null,
    text2: done ? (s.text2 ?? null) : null,
    confidence: done ? s.confidence : null,
    figs: done ? (s.figs || null) : null,
    shotId: s.id, job: !done && activeJobs.has(key) ? key : null,
    rotate: 0, createdAt: Date.now(), fromLamp: true, turned: !!(done && s.rotated),
  });
  await shots.del(s.id);
  return true;
}

/** Het concept dat nu open staat terug in de lijst met opnames zetten (om eerst een andere na te kijken). */
async function returnDraft(bookId) {
  const d = await db.get('drafts', bookId);
  if (!d) return;
  const running = d.job && activeJobs.has(d.job) && d.job === `shot:${d.shotId}`;
  await shots.put({
    id: d.shotId || Date.now(), bookId, image: d.image, thumb: d.thumb || null, rotated: null,
    text: d.text, text2: d.text2 ?? null, confidence: d.confidence ?? null, figs: d.figs || null,
    status: d.text != null ? 'done' : running ? 'busy' : 'new', createdAt: new Date(d.createdAt).toISOString(),
  });
  await db.del('drafts', bookId);
}

/* ---------- Fotomodus: opnames als foto in een map ---------- */

/** Waar de volgende foto van dit boek heen gaat: { from, n, sub, name }. */
function fotoTarget(book, from = book.nextPage) {
  const n = book.perShot === 1 ? 1 : 2;
  const chs = [...(book.chapters || [])].sort((a, b) => a.start - b.start);
  const ch = chapterFor(book, from);
  const sub = ch ? (ch.folder || chapterFolder(ch.title, chs.indexOf(ch) + 1)) : '';
  return { from, n, sub, name: fileName(from, n) };
}
const fotoLabel = (t) => t ? (t.n === 2 ? `p. ${t.from}–${t.from + 1}` : `p. ${t.from}`) : '';
const fotoPath = (t) => (t.sub ? t.sub + '/' : '') + t.name;

/** Laatst weggeschreven foto per boek (om hem over te kunnen doen). */
const lastFoto = {
  get: (bookId) => { try { return JSON.parse(localStorage.getItem('boekscanner-laatste-' + bookId)); } catch { return null; } },
  set: (bookId, t) => localStorage.setItem('boekscanner-laatste-' + bookId, JSON.stringify(t)),
  clear: (bookId) => localStorage.removeItem('boekscanner-laatste-' + bookId),
};

/** Opnames die nog in een map moeten (bijvoorbeeld omdat er nog geen map gekozen is). */
async function pendingFotos(bookId) {
  return (await shots.all()).filter(s => s.status === 'file' && (!bookId || s.bookId === bookId)).sort((a, b) => a.id - b.id);
}

/**
 * Een binnengekomen opname van een fotoboek: meteen een paginanummer en naam geven
 * (zodat de volgorde vastligt) en veilig in de app bewaren tot hij in de map staat.
 */
async function receiveFoto(book, m) {
  const t = fotoTarget(book);
  // De mapnaam van een hoofdstuk vastleggen zodra hij gebruikt wordt, zodat hij niet meer verandert.
  const ch = chapterFor(book, t.from);
  if (ch && !ch.folder) ch.folder = t.sub;
  book.nextPage = t.from + t.n;
  book.updatedAt = Date.now();
  await db.put('books', book);
  await shots.put({ id: m.id, bookId: book.id, width: m.w, height: m.h, image: toBlob(m.img), createdAt: m.createdAt, status: 'file', file: t });
  return t;
}

/** Welke opnames al ontvangen zijn (de laatste 300), ook na herladen. */
const fotoSeen = {
  ids: (() => { try { return JSON.parse(localStorage.getItem('boekscanner-ontvangen')) || []; } catch { return []; } })(),
  has(id) { return this.ids.includes(id); },
  add(id) { this.ids = [...this.ids, id].slice(-300); localStorage.setItem('boekscanner-ontvangen', JSON.stringify(this.ids)); },
};

/** Schrijft wachtende opnames naar de map van hun boek, één voor één en op volgorde. */
const fotoWriter = {
  running: false,
  again: false,
  blocked: {},   // bookId → 'nodir' | 'noperm' | 'error'
  async kick() {
    if (PHONE) return;
    if (this.running) { this.again = true; return; }
    this.running = true;
    try {
      do {
        this.again = false;
        const skip = new Set();
        for (const s of await pendingFotos()) {
          if (skip.has(s.bookId)) continue;
          const handle = await getDir(s.bookId).catch(() => null);
          const why = !handle ? 'nodir' : (await access(handle)) !== 'granted' ? 'noperm' : null;
          if (why) { this.blocked[s.bookId] = why; skip.add(s.bookId); bus.emit({ key: `foto:${s.bookId}`, type: 'foto' }); continue; }
          try {
            await writeFile(handle, s.file.sub, s.file.name, s.image);
          } catch (err) {
            console.error(err);
            this.blocked[s.bookId] = 'error';
            skip.add(s.bookId);
            bus.emit({ key: `foto:${s.bookId}`, type: 'foto' });
            continue;
          }
          delete this.blocked[s.bookId];
          lastFoto.set(s.bookId, s.file);
          await shots.del(s.id);
          bus.emit({ key: `foto:${s.bookId}`, type: 'foto' });
        }
      } while (this.again);
    } finally { this.running = false; }
  },
};

/** De verbinding met de iPhone blijft bestaan zolang de app openstaat, ook tijdens het nakijken. */
let desk = null;
function ensureDesk(bookId) {
  if (!desk) {
    const d = desk = { bookId, ui: null, code: null };
    d.link = host({
      ready(code) { d.code = code; d.ui?.ready(code); },
      open() { d.ui?.open(); },
      close() { d.ui?.close(); },
      error(text) { d.ui?.error(text); },
      async message(m) {
        if (!m || typeof m !== 'object') return;
        if (m.t === 'shot') {
          // Opnames één voor één afhandelen: bij een fotoboek bepaalt de volgorde het paginanummer.
          d.chain = (d.chain || Promise.resolve()).then(() => onShot(m)).catch(err => console.error(err));
          return;
        }
        d.ui?.message(m);
      },
    });
    async function onShot(m) {
      const book = await db.get('books', d.bookId);
      if (book?.mode === 'foto') {
        // Al eerder ontvangen (de bevestiging kwam niet aan)? Dan niet nog eens onder een nieuw nummer opslaan.
        const isNew = !fotoSeen.has(m.id) && !await shots.get(m.id);
        const t = isNew ? await receiveFoto(book, m) : null;
        if (isNew) fotoSeen.add(m.id);
        d.link.send({ t: 'ack', id: m.id });
        if (!isNew) return;
        if (d.ui?.foto) d.ui.shot(t); else toast(`Foto ${fotoLabel(t)} ontvangen`);
        fotoWriter.kick();
        return;
      }
      const isNew = !await shots.get(m.id);
      if (isNew) {
        await shots.put({ id: m.id, bookId: d.bookId, width: m.w, height: m.h, image: toBlob(m.img), createdAt: m.createdAt, status: 'new' });
      }
      d.link.send({ t: 'ack', id: m.id });
      if (!isNew) return;
      if (d.ui) d.ui.shot(); else toast('Nieuwe opname van de lamp ontvangen');
      addThumb(m.id);
      bg.kick();
    }
  }
  desk.bookId = bookId;
  return desk;
}

async function viewDesk(id) {
  const book = await db.get('books', id);
  if (!book) return go('#/', true);
  const isFoto = book.mode === 'foto';

  render(`
    <section class="view view-desk">
      <header class="top">
        <a class="back" href="#/boek/${id}">${icon('back')} ${esc(book.title)}</a>
      </header>
      <h1 class="h1">${isFoto ? "Foto's maken met de lamp" : 'Scannen met de lamp'}</h1>

      <div class="desk">
        <div class="desk-main">
          <div class="pair" id="pair">
            <div class="qr" id="qr"><p class="muted small">Koppelcode maken…</p></div>
            <div class="pair-text">
              <h2>Koppel je iPhone</h2>
              <ol class="muted small">
                <li>Open de Camera-app op je iPhone en richt hem op deze code.</li>
                <li>Tik op de link die verschijnt.</li>
                <li>Tik op het scherm van de iPhone en leg hem liggend op de lamp.</li>
              </ol>
              <p class="muted small">iPhone en computer moeten op hetzelfde wifi-netwerk zitten. Al eerder gekoppeld? Open dan gewoon de Boekscanner-pagina op je iPhone weer.</p>
              <p class="muted small" id="pair-err"></p>
            </div>
          </div>
          <figure class="live" id="live-wrap" hidden>
            <canvas id="live" role="img" aria-label="Live beeld van de iPhone"></canvas>
            <div class="live-badge" id="live-badge" role="status" hidden></div>
          </figure>
          <div class="desk-bar">
            <span class="pill" id="link-state">niet gekoppeld</span>
            <span class="pill" id="cam-state" hidden></span>
            <span class="pill pill-warn" id="res-warn" hidden>camera levert geen 4K</span>
            <span class="pill" id="fix-state" hidden></span>
            <span class="pill" id="shot-count" hidden></span>
            <span class="spacer"></span>
            <button class="btn btn-quiet" data-act="fix" id="fix" title="Schuin liggend boek rechtzetten, alsof het loodrecht onder de camera ligt (alleen in dit beeld)">Rechtzetten <kbd>S</kbd></button>
            <button class="btn btn-quiet" data-act="zoom" id="zoom" title="Inzoomen op het boek (alleen in dit beeld; de opname blijft het hele beeld)">Inzoomen <kbd>Z</kbd></button>
            <button class="btn btn-quiet" data-act="turn" id="turn" title="Live beeld een kwartslag draaien">${icon('rotate')} Draaien <kbd>R</kbd></button>
            <button class="btn btn-quiet btn-auto" data-act="auto" id="auto" disabled title="Neemt vanzelf op zodra je het boek stilhoudt">Start automatisch opnemen <kbd>A</kbd></button>
            <button class="btn btn-primary" data-act="shoot" id="shoot" disabled>Opnemen <kbd>spatie</kbd></button>
          </div>
          <p class="muted small" id="desk-hint">Leg eerst het boek goed onder de camera en zoom eventueel in. Staat de lijn <em>rug</em> niet op de rug van het boek, sleep hem er dan naartoe. Klik daarna op <strong>Start automatisch opnemen</strong>: daarna neemt de iPhone vanzelf op als je omslaat en stilhoudt. Of druk zelf op de spatiebalk.</p>
        </div>

        ${isFoto ? `<aside class="desk-side foto-side">
          <div class="block-head"><h2>Foto's</h2></div>
          <div class="foto-map" id="foto-map"><p class="muted small">Map openen…</p></div>
          <div class="foto-next">
            <span class="muted small">Volgende foto</span>
            <div class="foto-name" id="foto-name"></div>
            <div class="stepper">
              <button class="step" data-act="foto-dec" aria-label="Terug">−</button>
              <button class="step-val" data-act="foto-set" id="foto-pages" aria-label="Paginanummer kiezen"></button>
              <button class="step" data-act="foto-inc" aria-label="Verder">+</button>
            </div>
          </div>
          <div class="foto-acts">
            <button class="btn btn-quiet" data-act="foto-chapter">${icon('plus')} Hoofdstuk</button>
            <button class="btn btn-quiet" data-act="foto-redo" id="foto-redo" disabled>Laatste overdoen</button>
          </div>
          <p class="muted small" id="foto-sum"></p>
          <ul class="foto-list" id="foto-list"></ul>
        </aside>` : `<aside class="desk-side">
          <div class="block-head">
            <h2>Opnames <span class="muted" id="inbox-n"></span></h2>
          </div>
          <p class="muted small">Volgende pagina: p. <span id="next-p">${book.nextPage}</span>. Elke opname van een open boek wordt twee pagina's. Klik op een opname om hem na te kijken, ook als hij nog herkend wordt.</p>
          <ul class="inbox" id="inbox"></ul>
          <button class="btn btn-primary btn-block" data-act="review" id="review" disabled>Nakijken en opslaan</button>
        </aside>`}
      </div>
    </section>
  `);

  let alive = true;
  let lastFrame = null;
  const thumbs = new Map();   // opname-id → object-URL van de voorbeeldfoto
  // Inzoomen op het boek: alleen de weergave, de camera blijft op 1x en de opname is het hele beeld.
  // Staat bij elke start uit: eerst het boek goed leggen, dan zelf kiezen.
  let zoomOn = false;
  let box = null;   // gladgestreken uitsnede { x, y, w, h } in pixels van het voorbeeldbeeld
  const probe = document.createElement('canvas');
  const setZoom = (on) => {
    zoomOn = on;
    $('#zoom').classList.toggle('btn-on', on);
    if (lastView) drawFrame(lastView);
  };
  // Rechtzetten: het tekstblok wordt een rechthoek, alsof het boek loodrecht onder de camera ligt.
  // Ook bij elke start uit. Alleen de weergave; de opname blijft de gewone foto.
  let fixOn = false, fixQuad = null, fixMiss = 0, lastView = null;
  const fixCanvas = document.createElement('canvas'), fixSrc = document.createElement('canvas');
  const setFix = (on) => {
    fixOn = on; fixQuad = null; fixMiss = 0; box = null;
    $('#fix').classList.toggle('btn-on', on);
    $('#fix-state').hidden = true;
    if (lastFrame) showFrame(lastFrame);
  };
  function trackFix(bmp) {
    const found = findTextQuad(bmp, 640);
    const st = $('#fix-state');
    if (!found) {
      // Even geen tekst te zien (omslaan, hand in beeld): de laatste stand houden.
      if (++fixMiss >= 6) { fixQuad = null; st.hidden = false; st.textContent = 'rechtzetten lukt niet'; }
      return;
    }
    fixMiss = 0;
    st.hidden = false;
    st.textContent = found.dev < MIN_DEV ? 'ligt recht' : `${Math.round(found.dev)}° scheef · rechtgezet`;
    if (!fixQuad) { fixQuad = found.quad.map(p => [...p]); return; }
    // Rustig volgen, net als bij inzoomen.
    const d = Math.max(...found.quad.map((p, i) => Math.hypot(p[0] - fixQuad[i][0], p[1] - fixQuad[i][1])));
    if (d < 0.01 * Math.max(bmp.width, bmp.height)) return;
    fixQuad.forEach((p, i) => { p[0] += (found.quad[i][0] - p[0]) * 0.35; p[1] += (found.quad[i][1] - p[1]) * 0.35; });
  }
  function fixed(bmp) {
    const w = bmp.width, h = bmp.height;
    if (fixSrc.width !== w || fixSrc.height !== h) { fixSrc.width = fixCanvas.width = w; fixSrc.height = fixCanvas.height = h; }
    const sg = fixSrc.getContext('2d', { willReadFrequently: true });
    sg.drawImage(bmp, 0, 0);
    const px = warpRGBA(sg.getImageData(0, 0, w, h), plan(fixQuad, w, h));
    fixCanvas.getContext('2d').putImageData(new ImageData(px, w, h), 0, 0);
    return fixCanvas;
  }
  function showFrame(bmp) {
    if (fixOn) trackFix(bmp);
    lastView = fixOn && fixQuad ? fixed(bmp) : bmp;
    trackBook(lastView);
    drawFrame(lastView);
  }
  function trackBook(bmp) {
    const k = 480 / Math.max(bmp.width, bmp.height);
    probe.width = Math.round(bmp.width * k); probe.height = Math.round(bmp.height * k);
    probe.getContext('2d', { willReadFrequently: true }).drawImage(bmp, 0, 0, probe.width, probe.height);
    const b = findBookBox(grayFromCanvas(probe));
    if (!b) return;
    // Wat ruimte eromheen, en binnen het beeld blijven.
    const m = 0.03 * Math.max(b.w, b.h);
    let x = Math.max(0, b.x - m), y = Math.max(0, b.y - m);
    const r = { x: x / k, y: y / k, w: (Math.min(probe.width, b.x + b.w + m) - x) / k, h: (Math.min(probe.height, b.y + b.h + m) - y) / k };
    if (!box) { box = r; return; }
    // Rustig volgen: kleine verschuivingen negeren, grotere geleidelijk overnemen.
    const d = Math.max(Math.abs(r.x - box.x), Math.abs(r.y - box.y), Math.abs(r.w - box.w), Math.abs(r.h - box.h));
    if (d < 0.03 * Math.max(bmp.width, bmp.height)) return;
    for (const key of ['x', 'y', 'w', 'h']) box[key] += (r[key] - box[key]) * 0.35;
  }
  function drawFrame(bmp) {
    const c = $('#live');
    if (!c) return;
    const src = zoomOn && box ? box : { x: 0, y: 0, w: bmp.width, h: bmp.height };
    // Niet kleiner tekenen dan het beeld was: bij inzoomen schalen we op tot de oorspronkelijke grootte.
    const scale = Math.max(bmp.width, bmp.height) / Math.max(src.w, src.h);
    const w = Math.round(src.w * scale), h = Math.round(src.h * scale);
    const deg = lampTurn.state.deg;
    const side = deg % 180 !== 0;
    const cw = side ? h : w, ch = side ? w : h;
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const g = c.getContext('2d');
    g.save();
    g.translate(c.width / 2, c.height / 2);
    g.rotate((deg * Math.PI) / 180);
    g.drawImage(bmp, src.x, src.y, src.w, src.h, -w / 2, -h / 2, w, h);
    g.restore();
    view = { bw: bmp.width, src, scale, deg, cw: c.width, ch: c.height };
    drawSpine(g);
  }
  /* De rug als lijn in het live beeld. Gevonden in de opnames (stippellijn) of door jou versleept
     (doorgetrokken). Geldt voor de foto zoals de iPhone hem stuurt; bij een kwartslag of rechtzetten
     laten we hem weg, want dan loopt de rug niet meer van boven naar beneden in de foto. */
  let spine = book.spine ? { ...book.spine } : null;
  let view = null, dragging = false;
  const spineOk = () => !isFoto && view && !(fixOn && fixQuad) && view.deg % 180 === 0;
  const toCanvas = (xf) => { let X = (xf * view.bw - view.src.x) * view.scale; return view.deg === 180 ? view.cw - X : X; };
  const toRaw = (X) => { if (view.deg === 180) X = view.cw - X; return (X / view.scale + view.src.x) / view.bw; };
  function drawSpine(g) {
    if (!spineOk()) return;
    const X = toCanvas(spine ? spine.x : 0.5);
    if (X < 0 || X > view.cw) return;
    const lw = Math.max(2, view.cw / 500);
    g.save();
    g.lineWidth = lw * (dragging ? 1.6 : 1);
    g.strokeStyle = spine?.hand ? 'rgba(255,140,0,0.95)' : spine ? 'rgba(255,255,255,0.9)' : 'rgba(255,255,255,0.45)';
    g.shadowColor = 'rgba(0,0,0,0.6)'; g.shadowBlur = lw * 2;
    if (!spine?.hand) g.setLineDash([lw * 6, lw * 4]);
    g.beginPath(); g.moveTo(X, 0); g.lineTo(X, view.ch); g.stroke();
    g.setLineDash([]);
    g.font = `600 ${Math.round(lw * 9)}px system-ui, sans-serif`;
    g.fillStyle = g.strokeStyle;
    g.textAlign = 'center';
    g.fillText(spine?.hand ? 'rug (vast)' : spine ? 'rug' : 'rug?', X, lw * 12);
    g.restore();
  }
  const liveX = (e) => { const c = $('#live'), r = c.getBoundingClientRect(); return [(e.clientX - r.left) * c.width / r.width, c.width / r.width]; };
  const nearSpine = (e) => {
    if (!spineOk()) return false;
    const [X, k] = liveX(e);
    return Math.abs(X - toCanvas(spine ? spine.x : 0.5)) <= 16 * k;
  };
  async function saveSpine(next) {
    spine = next;
    const b = await db.get('books', id);
    if (!b) return;
    b.spine = next;
    await db.put('books', b);
  }
  const liveEl = $('#live');
  liveEl.addEventListener('pointerdown', (e) => {
    if (!nearSpine(e)) return;
    dragging = true;
    liveEl.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  liveEl.addEventListener('pointermove', (e) => {
    if (!dragging) { liveEl.style.cursor = nearSpine(e) ? 'col-resize' : ''; return; }
    const x = Math.min(0.95, Math.max(0.05, toRaw(liveX(e)[0])));
    spine = { x, hand: true };
    if (lastView) drawFrame(lastView);
  });
  const endDrag = async () => {
    if (!dragging) return;
    dragging = false;
    await saveSpine(spine);
    if (lastView) drawFrame(lastView);
    toast('Rug vastgezet. Dubbelklik op de lijn om hem weer zelf te laten zoeken.');
  };
  liveEl.addEventListener('pointerup', endDrag);
  liveEl.addEventListener('pointercancel', endDrag);
  liveEl.addEventListener('dblclick', async (e) => {
    if (!nearSpine(e) || !spine?.hand) return;
    await saveSpine({ x: spine.x, hand: false });
    if (lastView) drawFrame(lastView);
    toast('De rug wordt weer in elke opname gezocht');
  });
  const linkState = $('#link-state'), camState = $('#cam-state');

  const setLinked = (on) => {
    linkState.textContent = on ? 'iPhone gekoppeld' : 'niet gekoppeld';
    linkState.className = 'pill ' + (on ? 'pill-ok' : '');
    $('#shoot').disabled = !on;
    $('#auto').disabled = !on;
    if (!on) { $('#live-wrap').hidden = true; $('#pair').hidden = false; camState.hidden = true; }
  };
  const setAuto = (on) => {
    const b = $('#auto');
    b.dataset.on = on ? '1' : '';
    b.innerHTML = (on ? 'Stop automatisch opnemen' : 'Start automatisch opnemen') + ' <kbd>A</kbd>';
    b.classList.toggle('btn-on', on);
    $('#desk-hint').innerHTML = isFoto
      ? (on ? 'Automatisch opnemen staat aan: blader om en houd stil, de foto komt vanzelf in de map. Of druk op de spatiebalk.'
        : 'Leg het boek recht onder de camera, zonder schaduw of glans. Klik daarna op <strong>Start automatisch opnemen</strong>: elke keer dat je omslaat en stilhoudt, komt er een foto in de map. Of druk zelf op de spatiebalk.')
      : on
      ? 'Automatisch opnemen staat aan: blader om en houd stil, de iPhone neemt vanzelf op. Of druk op de spatiebalk.'
      : 'Leg eerst het boek goed onder de camera en zoom eventueel in. Staat de lijn <em>rug</em> niet op de rug van het boek, sleep hem er dan naartoe. Klik daarna op <strong>Start automatisch opnemen</strong>: daarna neemt de iPhone vanzelf op als je omslaat en stilhoudt. Of druk zelf op de spatiebalk.';
  };

  if (isFoto) setAuto(false);   // uitleg voor de fotomodus
  const d = ensureDesk(id);
  const link = d.link;
  let frameBusy = false;
  d.ui = {
    ready(code) {
      if (!alive) return;
      const url = new URL('lamp.html', location.href);
      url.search = location.search;   // testinstellingen meenemen
      url.hash = 'koppel=' + code;
      const qr = qrcode(0, 'M');
      qr.addData(url.href);
      qr.make();
      $('#qr').innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true }) + `<a class="muted small qr-link" href="${esc(url.href)}" target="_blank" rel="noopener">link</a>`;
      $('#pair-err').textContent = '';
    },
    open() { setLinked(true); toast('iPhone gekoppeld'); },
    close() {
      setLinked(false);
      $('#pair-err').textContent = 'Verbinding weg. De iPhone probeert het vanzelf opnieuw; scan anders de code nog eens.';
    },
    error(text) { $('#pair-err').textContent = text; },
    foto: isFoto,
    async shot(t) {
      flash();
      if (isFoto) {
        showBadge(`✓ Opgenomen · ${fotoLabel(t)} · blader door`, 'ok');
        return drawFoto();
      }
      await drawInbox();
      // Op het beeld zelf laten zien dat deze pagina's binnen zijn, tot er wordt omgeslagen.
      const newest = lastInfo.items[lastInfo.items.length - 1];
      const at = newest && lastInfo.at.get(newest.id);
      showBadge(`✓ Opgenomen${at ? ' · ' + pagesLabel(at) : ''} · blader door`, 'ok');
    },
    message(m) {
      if (m.t === 'hello') {
        // Nieuwe sessie op de computer: automatisch opnemen begint altijd uit, ook als de iPhone nog aan stond.
        if (m.auto && !d.autoReset) { link.send({ t: 'auto', on: false }); m.auto = false; }
        d.autoReset = true;
        setAuto(!!m.auto); setLinked(true); return;
      }
      if (m.t === 'preview') {
        // Komt er een beeld binnen terwijl het vorige nog getekend wordt, dan dat nieuwe overslaan.
        if (m.img && !frameBusy) {
          frameBusy = true;
          createImageBitmap(toBlob(m.img)).then((bmp) => {
            if (!alive) return bmp.close();
            if (lastFrame) lastFrame.close();
            lastFrame = bmp;
            showFrame(bmp);
          }).catch(() => {}).finally(() => { frameBusy = false; });
        }
        if (!link.connected) return;
        $('#pair').hidden = true;
        $('#live-wrap').hidden = false;
        camState.hidden = !m.state;
        camState.textContent = m.state || '';
        // Omslaan: het vinkje van de vorige opname mag weg. Stil zonder omslaan: zeggen dat deze al binnen is.
        if (m.state === 'beweging' && badgeKind !== 'wait' && Date.now() - badgeAt > 1200) hideBadge();
        if (m.state === 'stil · zelfde pagina' && !badgeKind) showBadge('Deze pagina is al opgenomen · blader door', 'same');
        if (typeof m.auto === 'boolean') setAuto(m.auto);
        if (m.w) $('#res-warn').hidden = Math.max(m.w, m.h) >= 3840;
      }
    },
  };
  $('#zoom').classList.toggle('btn-on', zoomOn);
  if (d.code) d.ui.ready(d.code);
  if (link.connected) setLinked(true);

  function flash() {
    const w = $('#live-wrap');
    w.classList.remove('flash'); void w.offsetWidth; w.classList.add('flash');
  }

  const pagesLabel = (at) => at ? (at.n === 2 ? `p. ${at.from}–${at.from + 1}` : `p. ${at.from}`) : '';
  const stateLabel = (s) => {
    const job = activeJobs.get(`shot:${s.id}`);
    if (s.status === 'done') return `klaar · ${s.confidence ?? '?'}% zeker`;
    if (s.status === 'error') return 'herkennen mislukt · klik om opnieuw te proberen';
    if (job) return `herkennen… <span data-prog="${s.id}">${job.pct ? job.pct + '%' : ''}</span>`;
    return 'wacht op herkenning';
  };

  /* Melding op het live beeld: opnemen, opgenomen (met paginanummers) of al opgenomen. */
  let badgeKind = null, badgeAt = 0, badgeTimer = null;
  function showBadge(text, kind) {
    const b = $('#live-badge');
    if (!b) return;
    b.textContent = text;
    b.className = 'live-badge live-badge-' + kind;
    b.hidden = false;
    badgeKind = kind; badgeAt = Date.now();
    clearTimeout(badgeTimer);
    // Opnemen zonder antwoord van de iPhone: na een tijdje weer weg.
    if (kind === 'wait') badgeTimer = setTimeout(() => { if (badgeKind === 'wait') hideBadge(); }, 8000);
  }
  function hideBadge() {
    const b = $('#live-badge');
    if (b) b.hidden = true;
    badgeKind = null;
    clearTimeout(badgeTimer);
  }

  let lastInfo = { items: [], at: new Map() };
  let drawing = null, again = false;
  /** Tekent de lijst opnieuw; tegelijk binnenkomende verzoeken worden samengevoegd. */
  async function drawInbox() {
    if (drawing) { again = true; return drawing; }
    drawing = (async () => {
      do {
        again = false;
        if (!alive) return;
        const [items, b, draft] = await Promise.all([inboxOf(id), db.get('books', id), db.get('drafts', id)]);
        if (!alive || !b) return;
        const at = pagesFor(b, items, draft);
        lastInfo = { items, at };
        $('#next-p').textContent = b.nextPage;
        // Teller naast het live beeld: hoeveel opnames er klaarliggen en wat de laatste was.
        const newest = items[items.length - 1];
        const cnt = $('#shot-count');
        cnt.hidden = !items.length;
        cnt.textContent = items.length ? `${items.length} ${items.length === 1 ? 'opname' : 'opnames'} · laatste ${pagesLabel(at.get(newest.id))}` : '';
        $('#inbox-n').textContent = items.length ? `(${items.length})` : '';
        $('#review').disabled = !items.length && !draft;
        $('#review').textContent = draft ? 'Verder met nakijken' : 'Nakijken en opslaan';
        // Voorbeeldfoto's maar één keer laden; die van verdwenen opnames opruimen.
        const ids = new Set(items.map(s => s.id));
        for (const [k, u] of thumbs) if (!ids.has(k)) { URL.revokeObjectURL(u); thumbs.delete(k); }
        for (const s of items) if (!thumbs.has(s.id) && s.thumb) thumbs.set(s.id, URL.createObjectURL(s.thumb));
        // Nieuwste opname bovenaan, zodat hij niet onder in de lijst verdwijnt.
        const rows = items.map((s, i) => `<li class="inbox-row${s.status === 'error' ? ' inbox-err' : ''}">
            <button class="inbox-open" data-act="open-shot" data-id="${s.id}" aria-label="Opname ${i + 1} nakijken">
              ${thumbs.has(s.id) ? `<img src="${thumbs.get(s.id)}" alt="">` : '<span class="inbox-ph"></span>'}
              <span class="inbox-txt"><strong>${i + 1}</strong> <span class="muted small">${esc(pagesLabel(at.get(s.id)))}</span>
                <span class="muted small">${stateLabel(s)}</span></span>
            </button>
            <button class="icon-btn" data-act="del-shot" data-id="${s.id}" aria-label="Opname ${i + 1} weggooien">${icon('trash')}</button>
          </li>`).reverse();
        if (draft) {
          rows.unshift(`<li class="inbox-row inbox-cur">
            <button class="inbox-open" data-act="review" aria-label="Verder met nakijken">
              <span class="inbox-ph"></span>
              <span class="inbox-txt"><strong>Open</strong> <span class="muted small">p. ${draft.pageNumber}${draft.text2 != null ? `–${draft.pageNumber + 1}` : ''}</span>
                <span class="muted small">${draft.text != null ? 'wordt nagekeken' : 'wordt herkend'}</span></span>
            </button>
          </li>`);
        }
        $('#inbox').innerHTML = rows.length ? rows.join('') : '<li class="muted small">Nog geen opnames. Ze verschijnen hier zodra de iPhone een pagina opneemt.</li>';
        for (const s of items) if (!s.thumb) addThumb(s.id);
      } while (again && alive);
    })().finally(() => { drawing = null; });
    return drawing;
  }

  /* ---------- Fotomodus ---------- */
  let fotoDrawing = null, fotoAgain = false;
  async function drawFoto() {
    if (fotoDrawing) { fotoAgain = true; return fotoDrawing; }
    fotoDrawing = (async () => {
      do {
        fotoAgain = false;
        if (!alive) return;
        const b = await db.get('books', id);
        if (!b) return;
        const handle = canUseFolders() ? await getDir(id).catch(() => null) : null;
        const perm = handle ? await access(handle) : 'none';
        const pend = await pendingFotos(id);
        let list = null;
        if (perm === 'granted') { try { list = await listPhotos(handle); } catch (err) { console.error(err); } }
        if (!alive) return;
        // De map
        const wait = pend.length ? ` <strong>${pend.length} ${pend.length === 1 ? 'foto wacht' : "foto's wachten"}</strong> en ${pend.length === 1 ? 'wordt' : 'worden'} opgeslagen zodra de map open is.` : '';
        $('#foto-map').innerHTML = !canUseFolders()
          ? `<p class="foto-warn">Deze browser kan niet in een map opslaan. Open de Boekscanner in <strong>Chrome</strong>.</p>`
          : !handle
            ? `<p class="muted small">Kies de map waarin de foto's van dit boek komen, bijvoorbeeld in Documenten.${wait}</p>
               <button class="btn btn-primary btn-block" data-act="foto-choose">Map kiezen</button>`
            : perm !== 'granted'
              ? `<p class="muted small">Map <strong>${esc(handle.name)}</strong>: de browser vraagt opnieuw toestemming.${wait}</p>
                 <button class="btn btn-primary btn-block" data-act="foto-allow">Toegang geven</button>`
              : `<p class="foto-dir">${icon('folder')} <strong>${esc(handle.name)}</strong> <button class="link" data-act="foto-choose">Andere map</button></p>
                 ${fotoWriter.blocked[id] === 'error' ? '<p class="foto-warn">Opslaan in de map mislukte. Bestaat de map nog? Kies hem eventueel opnieuw.</p>' : ''}
                 ${pend.length ? `<p class="muted small">${pend.length} ${pend.length === 1 ? 'foto wordt' : "foto's worden"} opgeslagen…</p>` : ''}`;
        // Volgende foto
        const t = fotoTarget(b);
        $('#foto-name').textContent = fotoPath(t);
        $('#foto-pages').textContent = fotoLabel(t);
        // Wat er al is: uit de map, plus wat nog wacht
        const items = [...(list || []).map(x => ({ ...x, n: x.to - x.from + 1 })), ...pend.map(x => ({ ...x.file, to: x.file.from + x.file.n - 1, waiting: true }))];
        const have = new Set();
        for (const x of items) for (let p = x.from; p <= x.to; p++) have.add(p);
        const pages = [...have].sort((a, c) => a - c);
        const missing = [];
        if (pages.length) for (let p = Math.min(b.startPage || 1, pages[0]); p < pages[pages.length - 1]; p++) if (!have.has(p)) missing.push(p);
        const cnt = $('#shot-count');
        cnt.hidden = !items.length;
        cnt.textContent = items.length ? `${items.length} ${items.length === 1 ? 'foto' : "foto's"}` : '';
        $('#foto-sum').innerHTML = list === null && !pend.length ? ''
          : !items.length ? 'Nog geen foto\'s in deze map.'
          : `${items.length} ${items.length === 1 ? 'foto' : "foto's"} · p. ${pages[0]}–${pages[pages.length - 1]}`
            + (missing.length ? `<br>Ontbreekt: <button class="link" data-act="foto-goto" data-n="${missing[0]}">${esc(ranges(missing))}</button>` : '');
        const recent = items.sort((a, c) => c.from - a.from).slice(0, 8);
        $('#foto-list').innerHTML = recent.map(x => `<li><span>${esc(fotoPath(x))}</span>${x.waiting ? '<span class="muted small">wacht</span>' : ''}</li>`).join('');
        $('#foto-redo').disabled = !pend.length && !lastFoto.get(id);
      } while (fotoAgain && alive);
    })().finally(() => { fotoDrawing = null; });
    return fotoDrawing;
  }

  async function setFotoNext(n) {
    const b = await db.get('books', id);
    b.nextPage = Math.max(1, n);
    b.updatedAt = Date.now();
    await db.put('books', b);
    drawFoto();
  }

  async function fotoAct(act, el) {
    const b = await db.get('books', id);
    const step = b.perShot === 1 ? 1 : 2;
    if (act === 'foto-inc') return setFotoNext(b.nextPage + step);
    if (act === 'foto-dec') return setFotoNext(b.nextPage - step);
    if (act === 'foto-goto') { await setFotoNext(+el.dataset.n); return toast(`Volgende foto: p. ${el.dataset.n}`); }
    if (act === 'foto-set') {
      const r = await sheet({
        title: 'Volgende foto begint bij pagina',
        body: `<label class="field"><input name="n" type="number" inputmode="numeric" min="1" value="${b.nextPage}"></label>`,
        actions: [{ label: 'Instellen', value: 'ok', style: 'btn-primary' }, { label: 'Annuleren', value: 'x' }],
      });
      if (r?.action === 'ok' && +r.form.n > 0) setFotoNext(+r.form.n);
      return;
    }
    if (act === 'foto-choose') {
      let handle;
      try { handle = await chooseDir(id); } catch (err) { if (err.name !== 'AbortError') toast('Map kiezen lukte niet'); return; }
      if ((await access(handle, true)) !== 'granted') return drawFoto();
      // Een map die al foto's van dit boek heeft: verder na de hoogste pagina.
      try {
        const have = await listPhotos(handle);
        const top = have.length ? Math.max(...have.map(x => x.to)) : 0;
        if (top >= b.nextPage) { b.nextPage = top + 1; await db.put('books', b); toast(`${have.length} foto's gevonden · verder bij p. ${top + 1}`); }
      } catch (err) { console.error(err); }
      delete fotoWriter.blocked[id];
      fotoWriter.kick();
      return drawFoto();
    }
    if (act === 'foto-allow') {
      const handle = await getDir(id);
      if ((await access(handle, true)) === 'granted') { delete fotoWriter.blocked[id]; fotoWriter.kick(); }
      return drawFoto();
    }
    if (act === 'foto-chapter') {
      const r = await sheet({
        title: 'Nieuw hoofdstuk',
        body: `
          <label class="field"><span>Naam</span><input name="title" maxlength="80" placeholder="Bijv. 3 Geheugen"></label>
          <label class="field"><span>Begint op pagina</span><input name="start" type="number" inputmode="numeric" min="1" value="${b.nextPage}"></label>
          <p class="muted small">De foto's vanaf deze pagina komen in een eigen map, bijvoorbeeld <em>03 Geheugen</em>. Begint het hoofdstuk op een rechterpagina, kies dan de linkerpagina ernaast.</p>`,
        actions: [{ label: 'Toevoegen', value: 'ok', style: 'btn-primary' }, { label: 'Annuleren', value: 'x' }],
      });
      if (r?.action !== 'ok') return;
      const start = Math.max(1, parseInt(r.form.start, 10) || b.nextPage);
      const title = (r.form.title || '').trim() || `Hoofdstuk ${(b.chapters || []).length + 1}`;
      const index = (b.chapters || []).filter(c => c.start < start).length + 1;
      (b.chapters ||= []).push({ id: uid(), title, start, folder: chapterFolder(title, index) });
      b.updatedAt = Date.now();
      await db.put('books', b);
      toast(`Map ${chapterFolder(title, index)} vanaf p. ${start}`);
      return drawFoto();
    }
    if (act === 'foto-redo') {
      const pend = await pendingFotos(id);
      let t = null;
      if (pend.length) { const last = pend[pend.length - 1]; t = last.file; await shots.del(last.id); }
      else {
        t = lastFoto.get(id);
        if (!t) return;
        const handle = await getDir(id);
        if ((await access(handle, true)) !== 'granted') return toast('Geef eerst toegang tot de map');
        await removeFile(handle, t.sub, t.name);
        lastFoto.clear(id);
      }
      b.nextPage = t.from;
      b.updatedAt = Date.now();
      await db.put('books', b);
      hideBadge();
      toast(`${fotoLabel(t)} verwijderd. Druk op de spatiebalk om hem opnieuw op te nemen.`);
      return drawFoto();
    }
  }

  const offBus = bus.on((ev) => {
    if (!alive) return;
    if (ev.type === 'turn') { if (lastView) drawFrame(lastView); return; }
    if (ev.type === 'spine') {
      if (ev.key === `spine:${id}` && !dragging) db.get('books', id).then(b => { if (alive && b) { spine = b.spine ? { ...b.spine } : null; if (lastView) drawFrame(lastView); } });
      return;
    }
    if (ev.type === 'progress') {
      const el = document.querySelector(`[data-prog="${ev.key.slice(5)}"]`);
      if (el) el.textContent = ev.pct + '%';
      return;
    }
    if (isFoto) { if (ev.type === 'foto' && ev.key === `foto:${id}`) drawFoto(); return; }
    drawInbox();
  });

  const capture = () => {
    if (!link.connected) return;
    link.send({ t: 'capture' });
    showBadge('Opnemen…', 'wait');
  };
  const toggleAuto = () => {
    if (!link.connected) return;
    const on = !$('#auto').dataset.on;
    setAuto(on);
    link.send({ t: 'auto', on });
  };
  const openShot = async (shotId) => {
    const draft = await db.get('drafts', id);
    if (draft && draft.shotId === shotId) return go(`#/boek/${id}/scan`);
    if (draft && draft.fromLamp) await returnDraft(id);
    else if (draft) {
      // Een concept dat niet van de lamp komt eerst afmaken.
      toast('Rond eerst de open scan af');
      return go(`#/boek/${id}/scan`);
    }
    if (await takeFromInbox(id, shotId)) go(`#/boek/${id}/scan`);
  };

  const onKey = (e) => {
    if (e.target.closest('input, textarea, select, [contenteditable]')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (document.querySelector('.sheet-wrap')) return;
    // Spatie neemt altijd op, ook als er net op een knop geklikt is (die knop niet nog eens indrukken).
    if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) capture(); return; }
    if (e.repeat) return;
    if (e.code === 'KeyR') lampTurn.set(lampTurn.state.deg + 90, true);
    if (e.code === 'KeyZ') setZoom(!zoomOn);
    if (e.code === 'KeyS') setFix(!fixOn);
    if (e.code === 'KeyA') toggleAuto();
  };
  const onKeyUp = (e) => { if (e.code === 'Space' && !e.target.closest('input, textarea, select')) e.preventDefault(); };
  const onClick = async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    // Knoppen in de balk niet vasthouden als focus: anders drukt de spatiebalk ze ook in.
    if (el.closest('.desk-bar')) el.blur();
    if (act === 'shoot') return capture();
    if (act === 'turn') return lampTurn.set(lampTurn.state.deg + 90, true);
    if (act === 'zoom') return setZoom(!zoomOn);
    if (act === 'fix') return setFix(!fixOn);
    if (act === 'auto') return toggleAuto();
    if (act.startsWith('foto-')) return fotoAct(act, el);
    if (act === 'del-shot') { await shots.del(+el.dataset.id); return drawInbox(); }
    if (act === 'open-shot') return openShot(+el.dataset.id);
    if (act === 'review') {
      if (await db.get('drafts', id)) return go(`#/boek/${id}/scan`);
      if (await takeFromInbox(id)) go(`#/boek/${id}/scan`);
    }
  };
  document.addEventListener('keydown', onKey);
  document.addEventListener('keyup', onKeyUp);
  app.addEventListener('click', onClick);
  cleanup = () => {
    alive = false;
    d.ui = null;   // de verbinding blijft open, zodat opnames binnenkomen terwijl je nakijkt
    offBus();
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('keyup', onKeyUp);
    app.removeEventListener('click', onClick);
    if (lastFrame) lastFrame.close();
    thumbs.forEach(u => URL.revokeObjectURL(u));
  };

  if (isFoto) { await drawFoto(); fotoWriter.kick(); return; }
  await drawInbox();
  bg.kick();
}

/** Bekijken / bewerken van een opgeslagen pagina. */
async function viewPage(id, n) {
  const book = await db.get('books', id);
  const page = await db.get('pages', pageId(id, n));
  if (!book || !page) return go(`#/boek/${id}`, true);
  const pages = (await db.pagesOf(id)).map(p => p.pageNumber).sort((a, b) => a - b);
  const i = pages.indexOf(n);
  const prev = pages[i - 1], next = pages[i + 1];
  const imgUrl = page.image ? URL.createObjectURL(page.image) : null;

  render(`
    <section class="view view-review">
      <header class="top">
        <a class="back" href="#/boek/${id}">${icon('back')} ${esc(book.title)}</a>
        <button class="icon-btn" data-act="delete" aria-label="Pagina verwijderen">${icon('trash')}</button>
      </header>
      <div class="review-head">
        <div class="pager">
          ${prev != null ? `<a class="step" href="#/boek/${id}/p/${prev}" aria-label="Vorige pagina">‹</a>` : '<span class="step off">‹</span>'}
          <span class="step-val">p. ${n}</span>
          ${next != null ? `<a class="step" href="#/boek/${id}/p/${next}" aria-label="Volgende pagina">›</a>` : '<span class="step off">›</span>'}
        </div>
        <span class="muted small">${esc(chapterFor(book, n)?.title || '')}</span>
      </div>
      ${imgUrl ? `<details class="photo-details"><summary>Foto bekijken</summary><figure class="photo"><img src="${imgUrl}" alt="Foto van pagina ${n}"></figure></details>` : ''}
      <label class="text-wrap">
        <span class="sr-only">Tekst</span>
        <textarea id="text" spellcheck="true" lang="${book.lang === 'eng' ? 'en' : 'nl'}">${esc(page.text)}</textarea>
      </label>
      <div id="figs0"></div>
      <p class="muted small" id="saved">Wijzigingen worden automatisch bewaard.</p>
    </section>
    <footer class="dock dock-2">
      <button class="btn btn-quiet" data-act="copy">${icon('copy')} Kopiëren</button>
      <button class="btn btn-quiet" data-act="rescan">${icon('camera')} Nieuwe foto</button>
    </footer>
  `);

  const ta = $('#text');
  const urls = [];
  const urlOf = (b) => { const u = URL.createObjectURL(b); urls.push(u); return u; };
  const showFigs = () => { $('#figs0').innerHTML = figureStrip(ta.value, page.figures, urlOf, { editable: !!page.scan }); };
  const autosize = () => { ta.style.height = 'auto'; ta.style.height = Math.max(260, ta.scrollHeight + 2) + 'px'; };
  autosize();
  showFigs();
  const store = async () => {
    page.text = ta.value;
    page.savedAt = Date.now();
    await db.put('pages', page);
    $('#saved').textContent = 'Bewaard';
    showFigs();
  };
  ta.addEventListener('input', () => {
    autosize();
    clearTimeout(ta._t);
    ta._t = setTimeout(() => { ta._t = null; store(); }, 400);
  });

  const onClick = async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    if (el.dataset.act === 'copy') { await copyText(ta.value); return; }
    if (el.dataset.act === 'fig-del') {
      clearTimeout(ta._t);
      ta.value = removeFigureRef(ta.value, +el.dataset.n);
      autosize();
      return store();
    }
    if (el.dataset.act === 'fig-edit') {
      if (!page.scan) return;
      const list = await editFigures(page.scan, boxesInText(ta.value, page.figures));
      if (!list) return;
      clearTimeout(ta._t);
      const r = await applyBoxes(ta.value, page.figures, page.scan, list);
      ta.value = r.text; page.figures = r.figures;
      autosize();
      return store();
    }
    if (el.dataset.act === 'rescan') {
      book.nextPage = n;
      await db.put('books', book);
      toast(`Leg pagina ${n} onder de lamp`);
      return go(`#/boek/${id}/lamp`);
    }
    if (el.dataset.act === 'delete') {
      if (!await confirmSheet(`Pagina ${n} verwijderen?`, 'Je kunt de pagina daarna opnieuw scannen.', 'Verwijderen', true)) return;
      await db.del('pages', page.id);
      toast(`Pagina ${n} verwijderd`);
      go(`#/boek/${id}`, true);
    }
  };
  app.addEventListener('click', onClick);
  cleanup = () => {
    app.removeEventListener('click', onClick);
    if (imgUrl) URL.revokeObjectURL(imgUrl);
    urls.forEach(u => URL.revokeObjectURL(u));
    if (ta._t) { clearTimeout(ta._t); page.text = ta.value; db.put('pages', page); }
  };
}

/* ---------- Exporteren ---------- */

/** Markdown van het boek (of één hoofdstuk). images: 'files' (verwijzingen naar beelden/…, de
    bestanden komen in files), 'urls' (voor de PDF) of 'none' (zonder beelden). */
function buildMarkdown(book, pages, chapterId, images = 'none', files = []) {
  const chs = chapterRanges(book);
  const only = chapterId ? chs.find(c => c.id === chapterId) : null;
  const list = pages
    .filter(p => !only || (p.pageNumber >= only.start && p.pageNumber <= only.end))
    .sort((a, b) => a.pageNumber - b.pageNumber);
  const out = [`# ${book.title}`];
  if (only) out.push(`## ${only.title}`);
  let cur = only ? only.id : undefined;
  for (const p of list) {
    if (!only) {
      const ch = chapterFor(book, p.pageNumber);
      if (ch && ch.id !== cur) { out.push(`## ${ch.title}`); cur = ch.id; }
    }
    let text = (p.text || '').trim();
    // Staat de hoofdstuktitel zelf als kop bovenaan de pagina? Dan niet dubbel.
    const ch = chapterFor(book, p.pageNumber);
    const first = text.match(/^#{1,6} (.*)(\n|$)/);
    if (ch && first && same(first[1], ch.title)) text = text.slice(first[0].length).trim();
    text = resolveFigures(text, p, images, files);
    out.push(`*p. ${p.pageNumber}*\n\n${text}`);
  }
  return out.join('\n\n') + '\n';
}

const same = (a, b) => {
  const n = (s) => s.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  return n(a) === n(b);
};

function slug(s) {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 60) || 'boek';
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('Gekopieerd'); }
  catch {
    const t = document.createElement('textarea');
    t.value = text; document.body.appendChild(t); t.select();
    document.execCommand('copy'); t.remove(); toast('Gekopieerd');
  }
}

async function shareFile(name, data, type = 'text/markdown') {
  const file = new File([data], name, { type });
  // Op de computer gewoon downloaden (naar Downloads); het deelmenu is daar geen opslaan.
  if (PHONE && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; }
    catch (err) { if (err.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function viewExport(id) {
  const book = await db.get('books', id);
  if (!book) return go('#/', true);
  const pages = await db.pagesOf(id);
  const pre = new URLSearchParams(location.hash.split('?')[1] || '').get('h');
  const chs = chapterRanges(book);
  let sel = pre && chs.some(c => c.id === pre) ? pre : '';

  const draw = () => {
    const files = [];
    const md = buildMarkdown(book, pages, sel || null, 'files', files);
    const plain = buildMarkdown(book, pages, sel || null, 'none');
    const words = plain.split(/\s+/).filter(Boolean).length;
    const nf = files.length;
    render(`
      <section class="view">
        <header class="top">
          <a class="back" href="#/boek/${id}">${icon('back')} ${esc(book.title)}</a>
        </header>
        <h1 class="h1">Exporteren</h1>
        ${chs.length ? `
          <label class="field">
            <span>Wat wil je exporteren?</span>
            <select id="sel">
              <option value="">Hele boek</option>
              ${chs.map(c => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.title)}</option>`).join('')}
            </select>
          </label>` : ''}
        <p class="muted small">Markdown · ${words.toLocaleString('nl-NL')} woorden${nf ? ` · ${nf} ${nf === 1 ? 'beeld' : 'beelden'}` : ''}</p>
        ${nf ? `<p class="muted small">Je krijgt een zip met het .md-bestand en een map <i>beelden</i>. Pak hem uit en open het .md-bestand, dan staan de beelden op hun plek.</p>` : ''}
        <button class="btn btn-quiet btn-block" data-act="pdf">${icon('share')} Als PDF bewaren</button>
        <pre class="preview">${esc(md.length > 4000 ? md.slice(0, 4000) + '\n…' : md)}</pre>
      </section>
      <footer class="dock dock-2">
        <button class="btn btn-quiet" data-act="copy">${icon('copy')} Kopiëren</button>
        <button class="btn btn-primary" data-act="share">${icon('share')} ${PHONE ? 'Bewaar / deel' : nf ? 'Downloaden (.zip)' : 'Downloaden (.md)'}</button>
      </footer>
    `);
    const ch = chs.find(c => c.id === sel);
    const base = `${slug(book.title)}${ch ? '-' + slug(ch.title) : ''}`;
    $('#sel')?.addEventListener('change', (e) => { sel = e.target.value; draw(); });
    // Kopiëren: alleen de tekst (beelden kun je niet als tekst kopiëren; de bijschriften blijven staan).
    $('[data-act="copy"]').onclick = () => copyText(plain);
    $('[data-act="share"]').onclick = async () => {
      if (!nf) return shareFile(`${base}.md`, md);
      const zip = await makeZip([{ name: `${base}.md`, text: md }, ...files]);
      shareFile(`${base}.zip`, zip, 'application/zip');
    };
    $('[data-act="pdf"]').onclick = async () => {
      const urls = [];
      const pmd = buildMarkdown(book, pages, sel || null, 'urls', urls);
      await printMarkdown(book.title + (ch ? ' - ' + ch.title : ''), pmd);
      urls.forEach(u => URL.revokeObjectURL(u));
    };
  };
  draw();
}

/* ---------- Back-up ---------- */

async function viewBackup() {
  let usage = '';
  try {
    const est = await navigator.storage?.estimate?.();
    if (est?.usage) usage = `${(est.usage / 1048576).toFixed(1)} MB in gebruik op dit toestel`;
  } catch {}
  const persisted = await navigator.storage?.persisted?.().catch(() => false);

  render(`
    <section class="view">
      <header class="top"><a class="back" href="#/">${icon('back')} Boeken</a></header>
      <h1 class="h1">Back-up</h1>
      <p class="lead">Je boeken staan alleen op ${PHONE ? 'deze iPhone' : 'deze computer'}. Maak af en toe een back-up, bijvoorbeeld naar iCloud Drive${PHONE ? ' via "Bewaar in Bestanden"' : ''}.</p>
      <div class="stack">
        <button class="btn btn-quiet btn-block" data-act="export">${icon('share')} Back-up maken</button>
        <button class="btn btn-quiet btn-block" data-act="import">Back-up terugzetten</button>
      </div>
      <p class="muted small">De back-up bevat alle teksten, hoofdstukken en voortgang, zonder foto's en beelden.</p>
      ${usage ? `<p class="muted small">${usage}${persisted ? ' · opslag beschermd' : ''}</p>` : ''}
      <hr class="rule">
      <p class="muted small">Boekscanner werkt offline. De tekstherkenning gebeurt op ${PHONE ? 'je telefoon' : 'je computer'}; er wordt niets verstuurd.</p>
      <p class="muted small">Versie ${esc(self.APP_VERSION || 'onbekend')}</p>
    </section>
  `);

  $('[data-act="export"]').onclick = async () => {
    const data = { app: 'boekscanner', version: 1, exportedAt: new Date().toISOString(), books: await db.all('books'), pages: (await db.all('pages')).map(({ image, scan, figures, ...p }) => p) };
    const d = new Date().toISOString().slice(0, 10);
    shareFile(`boekscanner-backup-${d}.json`, JSON.stringify(data, null, 1), 'application/json');
  };
  $('[data-act="import"]').onclick = () => { importInput.value = ''; importInput.click(); };
}

importInput.addEventListener('change', async () => {
  const f = importInput.files?.[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'boekscanner' || !Array.isArray(data.books)) throw new Error('Dit is geen Boekscanner-back-up.');
    if (!await confirmSheet('Back-up terugzetten?', `${data.books.length} ${data.books.length === 1 ? 'boek' : 'boeken'} en ${data.pages.length} pagina's. Boeken die al bestaan worden bijgewerkt.`, 'Terugzetten')) return;
    for (const b of data.books) await db.put('books', b);
    for (const p of data.pages) {
      const cur = await db.get('pages', p.id);
      await db.put('pages', { ...p, image: cur?.image || null, scan: cur?.scan || null, figures: cur?.figures || [] });
    }
    toast('Back-up teruggezet');
    go('#/');
  } catch (err) {
    toast(err.message || 'Terugzetten mislukt');
  }
});

/* ---------- Iconen (lijn, 1.6px) ---------- */

function icon(name) {
  const p = {
    back: '<path d="M15 5l-7 7 7 7"/>',
    chev: '<path d="M9 5l7 7-7 7"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    folder: '<path d="M3.5 7.5A1.5 1.5 0 015 6h4.5l2 2H19a1.5 1.5 0 011.5 1.5v8A1.5 1.5 0 0119 19H5a1.5 1.5 0 01-1.5-1.5z"/>',
    camera: '<path d="M4 8.5A1.5 1.5 0 015.5 7h2l1.5-2h6l1.5 2h2A1.5 1.5 0 0120 8.5v9a1.5 1.5 0 01-1.5 1.5h-13A1.5 1.5 0 014 17.5z"/><circle cx="12" cy="13" r="3.5"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
    trash: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/>',
    share: '<path d="M12 4v11M8 8l4-4 4 4M6 12v7h12v-7"/>',
    copy: '<rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a1 1 0 011-1h9"/>',
    rotate: '<path d="M20 12a8 8 0 11-2.3-5.6M20 4v4h-4"/>',
    more: '<circle cx="6" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18" cy="12" r="1.2"/>',
  }[name];
  return `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${p}</svg>`;
}

/* Tijdens typen de knoppenbalk verbergen, zodat het toetsenbord de tekst niet bedekt. */
document.addEventListener('focusin', (e) => { if (e.target.matches('textarea')) document.body.classList.add('typing'); });
document.addEventListener('focusout', (e) => { if (e.target.matches('textarea')) document.body.classList.remove('typing'); });

/* ---------- Start ---------- */

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
route();
// Opnames die nog niet herkend waren (bijvoorbeeld na herladen) alvast oppakken.
if (!PHONE) bg.kick();
