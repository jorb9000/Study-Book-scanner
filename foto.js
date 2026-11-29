/* Boekscanner — alleen foto's.
   De iPhone op de lamp is de camera (lamp.html, ongewijzigd). Deze pagina op de computer koppelt,
   toont het live beeld en zet elke opname als JPEG op volgorde in een map die je zelf kiest:
   0001.jpg, 0002.jpg, … Er wordt niets herkend; de foto's zijn het archief, de pdf komt daarna.

   Opslaan in een map kan alleen in Chrome (of Edge): die kennen showDirectoryPicker. In Safari gaan
   de foto's met dezelfde namen naar Downloads. Een opname wordt pas aan de iPhone bevestigd (en daar
   gewist) als hij in de map staat. */

import { host, toBlob } from './koppel.js';
import { makePdf } from './pdf.js';
import { ocrQueue } from './ocr-client.js';
import { orderByPageNumbers, describe } from './paginering.js';

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);

/* ---------- Kleine hulpjes ---------- */

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  t.classList.remove('show');
  void t.offsetWidth;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.classList.remove('show'); setTimeout(() => (t.hidden = true), 250); }, 2400);
}
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const NAME = /^(\d{4,})\.jpe?g$/i;
const nameOf = (n) => String(n).padStart(4, '0') + '.jpg';

/* Kleine opslag voor de gekozen map (een map-handle kan in IndexedDB bewaard worden, niet in localStorage). */
const kv = {
  db: null,
  open() {
    if (this.db) return Promise.resolve(this.db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('boekscanner-foto', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(this.db = r.result);
      r.onerror = () => rej(r.error);
    });
  },
  async get(k) { const d = await this.open(); return new Promise(res => { const q = d.transaction('kv').objectStore('kv').get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); }); },
  async set(k, v) { const d = await this.open(); return new Promise(res => { const t = d.transaction('kv', 'readwrite'); t.objectStore('kv').put(v, k); t.oncomplete = res; t.onerror = res; }); },
};

/* ---------- Draaien: weergave en foto ---------- */

/* De iPhone ligt liggend op de lamp; met R draai je het beeld tot het boek leesbaar is.
   De foto zelf wordt niet opnieuw ingepakt (dat kost kwaliteit): we zetten alleen de draaiing
   in de EXIF-gegevens, die Finder, Voorvertoning en browsers volgen. */
let deg = +(localStorage.getItem('boekscanner-foto-draai') || 0) % 360;
const EXIF_ORIENT = { 0: 1, 90: 6, 180: 3, 270: 8 };

/** JPEG met een minimaal EXIF-blok met alleen de draaiing (verliesvrij). */
export function withOrientation(buf, degrees) {
  const o = EXIF_ORIENT[degrees] || 1;
  const src = new Uint8Array(buf);
  if (o === 1 || src[0] !== 0xFF || src[1] !== 0xD8) return src;
  const app1 = new Uint8Array([
    0xFF, 0xE1, 0x00, 0x22,                         // APP1, lengte 34
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00,             // "Exif\0\0"
    0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08, // TIFF, big-endian, IFD op 8
    0x00, 0x01,                                     // één veld
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, // Orientation, SHORT, 1 waarde
    0x00, o, 0x00, 0x00,                            // de waarde
    0x00, 0x00, 0x00, 0x00,                         // geen volgende IFD
  ]);
  const out = new Uint8Array(src.length + app1.length);
  out.set(src.subarray(0, 2), 0);
  out.set(app1, 2);
  out.set(src.subarray(2), 2 + app1.length);
  return out;
}

/* ---------- De map ---------- */

const canPick = typeof window.showDirectoryPicker === 'function';
let dir = null;          // FileSystemDirectoryHandle met schrijfrecht, of null
let saved = [];          // { n, name, url } in volgorde
let nextN = 1;

async function testDir() {
  // Voor tests: de privémap van de browser gedraagt zich als een gewone map.
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('testboek', { create: true });
}

async function readDir(d) {
  const list = [];
  for await (const [name, h] of d.entries()) {
    const m = h.kind === 'file' && NAME.exec(name);
    if (m) list.push({ n: +m[1], name });
  }
  return list.sort((a, b) => a.n - b.n);
}

async function useDir(d) {
  dir = d;
  await kv.set('map', d);
  saved.forEach(s => s.url && URL.revokeObjectURL(s.url));
  saved = await readDir(d);
  nextN = (saved.length ? saved[saved.length - 1].n : 0) + 1;
  // Miniaturen van de laatste paar foto's die er al stonden.
  for (const s of saved.slice(-6)) {
    try { s.url = URL.createObjectURL(await (await d.getFileHandle(s.name)).getFile()); } catch {}
  }
  showMap();
  drawShots();
  writePending();
}

async function pickDir() {
  try {
    const d = params.get('testmap') ? await testDir()
      : await window.showDirectoryPicker({ id: 'boekscanner-fotos', mode: 'readwrite', startIn: 'desktop' });
    await useDir(d);
    toast(saved.length ? `Map ${d.name}: ${saved.length} foto's, verder met ${nameOf(nextN)}` : `Foto's gaan naar de map ${d.name}`);
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    // Chrome weigert systeemmappen en het bureaublad zelf; een map daarin mag wel.
    $('#map-note').textContent = err && err.name === 'SecurityError'
      ? 'Deze map mag de browser niet gebruiken. Kies een map daarin, bijvoorbeeld Bureaublad › Boekscans › Boeknaam.'
      : `Map kiezen lukte niet (${err && err.message || err}).`;
  }
}

/** Eerder gekozen map: in Chrome mag die direct, of na één klik op "Verder in deze map". */
async function restoreDir() {
  if (params.get('testmap')) return useDir(await testDir());
  const d = await kv.get('map').catch(() => null);
  if (!d || !d.queryPermission) return showMap();
  const p = await d.queryPermission({ mode: 'readwrite' });
  if (p === 'granted') return useDir(d);
  showMap(d);
}

function showMap(pending = null) {
  const bar = $('#map-bar'), go = $('#map-go');
  if (!canPick && !params.get('testmap')) {
    bar.classList.remove('need');
    $('#map-text').innerHTML = 'Deze browser kan niet in een map opslaan. De foto\'s gaan op volgorde naar je map <strong>Downloads</strong>. Wil je ze direct in een eigen map, open deze pagina dan in <strong>Chrome</strong>.';
    $('#map-pick').hidden = true;
    go.hidden = true;
    return;
  }
  if (dir) {
    bar.classList.remove('need');
    $('#map-text').innerHTML = `Foto's gaan naar de map <strong>${esc(dir.name)}</strong>. Volgende: ${nameOf(nextN)}`;
    $('#map-pick').textContent = 'Andere map…';
    go.hidden = true;
  } else if (pending) {
    bar.classList.add('need');
    $('#map-text').innerHTML = `Vorige keer: de map <strong>${esc(pending.name)}</strong>. De browser vraagt één keer of hij daar weer mag opslaan.`;
    go.hidden = false;
    go.onclick = async () => {
      const p = await pending.requestPermission({ mode: 'readwrite' }).catch(() => 'denied');
      if (p === 'granted') useDir(pending); else $('#map-note').textContent = 'Geen toestemming. Kies de map opnieuw.';
    };
  } else {
    bar.classList.add('need');
  }
  $('#map-note').textContent = '';
}

/* ---------- Opslaan ---------- */

const pending = [];      // binnengekomen maar nog niet opgeslagen (nog geen map)
const done = new Set(JSON.parse(localStorage.getItem('boekscanner-foto-ids') || '[]'));
let chain = Promise.resolve();

function remember(id) {
  done.add(id);
  localStorage.setItem('boekscanner-foto-ids', JSON.stringify([...done].slice(-200)));
}

async function save(m) {
  if (done.has(m.id)) { link.send({ t: 'ack', id: m.id }); return; }   // al opgeslagen, bevestiging kwam niet aan
  const bytes = withOrientation(m.img, deg);
  const blob = new Blob([bytes], { type: 'image/jpeg' });
  const n = nextN, name = nameOf(n);
  if (dir) {
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
  } else if (!canPick) {
    // Safari: downloaden met de juiste naam.
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove();
    localStorage.setItem('boekscanner-foto-volgende', String(n + 1));
  } else {
    pending.push(m);
    $('#map-bar').classList.add('need');
    $('#map-note').textContent = `${pending.length} opname${pending.length > 1 ? 's wachten' : ' wacht'} op een map. Kies een map, dan worden ze meteen opgeslagen.`;
    return;
  }
  nextN = n + 1;
  saved.push({ n, name, url: URL.createObjectURL(blob) });
  remember(m.id);
  link.send({ t: 'ack', id: m.id });
  flash();
  showBadge(`✓ ${name} opgeslagen · blader door`, 'ok');
  showMap();
  drawShots();
}

const queue = (m) => { chain = chain.then(() => save(m)).catch(err => { console.error(err); toast(`Opslaan mislukt: ${err.message || err}`); }); };

function writePending() {
  if (!dir) return;
  const list = pending.splice(0);
  list.forEach(queue);
}

async function undo() {
  const last = saved[saved.length - 1];
  if (!last || !dir) return;
  try {
    await dir.removeEntry(last.name);
  } catch (err) { return toast(`Weghalen lukte niet: ${err.message || err}`); }
  saved.pop();
  if (last.url) URL.revokeObjectURL(last.url);
  nextN = last.n;
  toast(`${last.name} weggehaald`);
  showMap();
  drawShots();
}

function drawShots() {
  const n = saved.length;
  $('#count').textContent = String(n);
  $('#count-text').textContent = n === 1 ? 'foto' : "foto's";
  $('#undo').disabled = !dir || !n;
  $('#shots').innerHTML = saved.slice(-6).reverse().map(s =>
    `<li>${s.url ? `<img src="${s.url}" alt="" style="image-orientation: from-image">` : '<img alt="">'}<div><div class="name">${esc(s.name)}</div></div></li>`).join('');
}

/* ---------- Live beeld ---------- */

let lastFrame = null, frameBusy = false;
function drawFrame(bmp) {
  const c = $('#live');
  const side = deg % 180 !== 0;
  const cw = side ? bmp.height : bmp.width, ch = side ? bmp.width : bmp.height;
  if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
  const g = c.getContext('2d');
  g.save();
  g.translate(cw / 2, ch / 2);
  g.rotate(deg * Math.PI / 180);
  g.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  g.restore();
}
function turn() {
  deg = (deg + 90) % 360;
  localStorage.setItem('boekscanner-foto-draai', String(deg));
  if (lastFrame) drawFrame(lastFrame);
}

function flash() {
  const w = $('#live-wrap');
  w.classList.remove('flash'); void w.offsetWidth; w.classList.add('flash');
}
let badgeKind = null, badgeAt = 0, badgeTimer = null;
function showBadge(text, kind) {
  const b = $('#live-badge');
  b.textContent = text;
  b.className = 'live-badge live-badge-' + kind;
  b.hidden = false;
  badgeKind = kind; badgeAt = Date.now();
  clearTimeout(badgeTimer);
  if (kind === 'wait') badgeTimer = setTimeout(() => { if (badgeKind === 'wait') hideBadge(); }, 8000);
}
function hideBadge() { $('#live-badge').hidden = true; badgeKind = null; clearTimeout(badgeTimer); }

/* ---------- Koppeling ---------- */

const setLinked = (on) => {
  $('#link-state').textContent = on ? 'iPhone gekoppeld' : 'niet gekoppeld';
  $('#link-state').className = 'pill ' + (on ? 'pill-ok' : '');
  $('#shoot').disabled = !on;
  $('#auto').disabled = !on;
  if (!on) { $('#live-wrap').hidden = true; $('#pair').hidden = false; $('#cam-state').hidden = true; }
};
const setAuto = (on) => {
  const b = $('#auto');
  b.dataset.on = on ? '1' : '';
  b.innerHTML = (on ? 'Stop automatisch opnemen' : 'Start automatisch opnemen') + ' <kbd>A</kbd>';
  b.classList.toggle('btn-on', on);
};

let autoReset = false;
const link = host({
  ready(code) {
    const url = new URL('lamp.html', location.href);
    url.search = params.get('peerhost') ? `?peerhost=${params.get('peerhost')}` : '';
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
  message(m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'shot') return queue(m);
    if (m.t === 'hello') {
      // Nieuwe sessie: automatisch opnemen begint uit, ook als de iPhone nog aan stond.
      if (m.auto && !autoReset) { link.send({ t: 'auto', on: false }); m.auto = false; }
      autoReset = true;
      setAuto(!!m.auto); setLinked(true);
      return;
    }
    if (m.t === 'preview') {
      if (m.img && !frameBusy) {
        frameBusy = true;
        createImageBitmap(toBlob(m.img)).then((bmp) => {
          if (lastFrame) lastFrame.close();
          lastFrame = bmp;
          drawFrame(bmp);
        }).catch(() => {}).finally(() => { frameBusy = false; });
      }
      if (!link.connected) return;
      $('#pair').hidden = true;
      $('#live-wrap').hidden = false;
      $('#cam-state').hidden = !m.state;
      $('#cam-state').textContent = m.state || '';
      if (m.state === 'beweging' && badgeKind !== 'wait' && Date.now() - badgeAt > 1200) hideBadge();
      if (m.state === 'stil · zelfde pagina' && !badgeKind) showBadge('Deze pagina is al opgenomen · blader door', 'same');
      if (typeof m.auto === 'boolean') setAuto(m.auto);
      if (m.w) $('#res-warn').hidden = Math.max(m.w, m.h) >= 3840;
    }
  },
});

function shoot() {
  if (!link.connected) return;
  if (canPick && !dir) toast('Kies eerst een map; de opname wacht zolang');
  link.send({ t: 'capture' });
  showBadge('Opnemen…', 'wait');
}
function toggleAuto() {
  if (!link.connected) return;
  const on = !$('#auto').dataset.on;
  if (on && canPick && !dir) { toast('Kies eerst een map'); return; }
  setAuto(on);
  link.send({ t: 'auto', on });
}

/* ---------- PDF ---------- */

let worker = null, jobN = 0;
const waiting = new Map();
function ask(msg) {
  if (!worker) {
    worker = new Worker('pdf-worker.js', { type: 'module' });
    worker.onmessage = (e) => { const w = waiting.get(e.data.id); waiting.delete(e.data.id); if (w) w(e.data); };
  }
  const id = ++jobN;
  return new Promise((res) => { waiting.set(id, res); worker.postMessage({ id, ...msg }); });
}

/** Hoe moeten de foto's gedraaid? Per foto kijkt de worker of de regels horizontaal of verticaal
    lopen. Welke kant boven is, laat de app lezen door de tekstherkenning: op hooguit drie foto's
    per richting (de opstelling staat vast, dus dat geldt voor het hele boek). Geeft per foto de
    extra draaiing met de klok mee. */
async function turns(files, st) {
  const dirs = [], sure = [];
  const samples = { h: [], v: [] };
  for (let i = 0; i < files.length; i++) {
    st.textContent = `Foto ${i + 1} van ${files.length} bekijken…`;
    const r = await ask({ op: 'probe', blob: files[i].blob });
    if (r.error) { dirs.push(null); sure.push(false); continue; }
    const d = r.horizontal ? 'h' : 'v';
    dirs.push(d); sure.push(r.sure);
    // Het omslag (de eerste foto) ligt vaak anders: liever voorbeelden uit het boek zelf.
    if (r.sure && i > 0 && samples[d].length < 3) samples[d].push(r.sample);
  }
  // Weinig tekst op de foto (titelpagina, lege pagina): dan ligt hij net als de rest.
  const nh = dirs.filter((d, i) => sure[i] && d === 'h').length, nv = dirs.filter((d, i) => sure[i] && d === 'v').length;
  if (nh || nv) for (let i = 0; i < dirs.length; i++) if (!sure[i]) dirs[i] = nv > nh ? 'v' : 'h';
  for (const d of ['h', 'v']) if (!samples[d].length && dirs[0] === d) {
    const r = await ask({ op: 'probe', blob: files[0].blob });
    if (!r.error) samples[d].push(r.sample);
  }
  const base = { h: 0, v: 90 };
  for (const d of ['h', 'v']) {
    if (!dirs.includes(d) || !samples[d].length) continue;
    st.textContent = 'Kijken welke kant boven is…';
    let up = 0, down = 0;
    for (const b of samples[d]) {
      try {
        const deg = await ocrQueue.orientation(b, 'nld');
        if (deg === 0) up++; else if (deg === 180) down++;
      } catch (err) { console.warn('[pdf] richting', err); }
      if (up >= 2 || down >= 2) break;
    }
    base[d] = (base[d] + (down > up ? 180 : 0)) % 360;
  }
  return dirs.map(d => (d ? base[d] : 0));
}

let pdfBusy = false;
const pdfInfo = [], pdfOrder = [];   // per foto wat de worker deed, en de volgorde in de pdf (voor de test)
async function makeBookPdf(files, title) {
  if (pdfBusy || !files.length) return;
  pdfBusy = true;
  const st = $('#pdf-state'), btn = $('#pdf-go');
  btn.disabled = true;
  const split = $('#pdf-split').checked;
  const pages = [], single = [], failed = [];
  pdfInfo.length = 0; pdfOrder.length = 0;
  try {
    const rot = await turns(files, st);
    // Een foto is een goed voorbeeld als de rug gevonden is en beide pagina's vol tekst staan
    // (ongeveer even hoge kaders). Foto's met weinig tekst krijgen het kader van het dichtstbijzijnde voorbeeld.
    const tall = (b, ar) => b.h > b.w * ar * 1.1;   // staand, zoals een volle bladzijde
    const good = (f) => f.split && !f.spineGuessed && !f.usedHint && f.left && f.right &&
      tall(f.left, f.ar) && tall(f.right, f.ar) && Math.abs(f.left.h - f.right.h) < 0.12 * Math.max(f.left.h, f.right.h);
    const res = new Array(files.length);
    let hint = null;
    const redo = [];
    for (let i = 0; i < files.length; i++) {
      st.textContent = `Foto ${i + 1} van ${files.length} bewerken…`;
      const r = await ask({ blob: files[i].blob, split, rot: rot[i], hint });
      res[i] = r;
      if (r.error) continue;
      if (good(r.info)) hint = r.info;
      // Later nog eens, met het kader van een volgende foto. Niet de eerste: dat is meestal het omslag.
      else if (!hint && split && i > 0) redo.push(i);
    }
    for (const i of redo) {
      const next = res.slice(i + 1).find(r => r && !r.error && good(r.info));
      if (!next) continue;
      st.textContent = `Foto ${i + 1} opnieuw bewerken…`;
      res[i] = await ask({ blob: files[i].blob, split, rot: rot[i], hint: next.info });
    }
    // Paginanummers lezen en de foto's zo nodig op volgorde zetten (een foto blijft één geheel).
    const ok = files.map((f, i) => i).filter(i => !res[i].error);
    let order = ok, note = '';
    try {
      const photos = [];
      for (let j = 0; j < ok.length; j++) {
        st.textContent = `Paginanummers lezen: foto ${j + 1} van ${ok.length}…`;
        const r = res[ok[j]], cands = [];
        for (const p of r.pages) cands.push(await ocrQueue.pageNumbers(p.blob, 'eng'));
        photos.push({ name: files[ok[j]].name, pages: cands });
      }
      const o = orderByPageNumbers(photos);
      order = o.order.map(j => ok[j]);
      note = describe(o);
      pdfOrder.length = 0; pdfOrder.push(...order.map(i => files[i].name));
    } catch (err) { console.warn('[pdf] paginanummers', err); }
    for (let i = 0; i < files.length; i++) if (res[i].error) failed.push(files[i].name);
    for (const i of order) {
      const r = res[i];
      pdfInfo.push({ name: files[i].name, rot: rot[i], ...r.info });
      if (split && !r.info.split) single.push(files[i].name);
      pages.push(...r.pages);
    }
    if (!pages.length) throw new Error('geen bruikbare foto\'s');
    st.textContent = 'PDF samenstellen…';
    const pdf = await makePdf(pages, title);
    const name = `${title}.pdf`;
    if (dir) {
      const fh = await dir.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      await w.write(pdf); await w.close();
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(pdf); a.download = name;
      document.body.append(a); a.click(); a.remove();
    }
    const mb = (pdf.size / 1048576).toFixed(1);
    let msg = `Klaar: ${name} (${pages.length} pagina's, ${mb} MB) staat ${dir ? 'in de map' : 'in Downloads'}.`;
    if (single.length) msg += ` Bij ${single.join(', ')} is geen rug gevonden; die staan er als één pagina in.`;
    if (failed.length) msg += ` Overgeslagen: ${failed.join(', ')}.`;
    if (note) msg += ' ' + note;
    st.textContent = msg;
    toast(`${name} gemaakt`);
  } catch (err) {
    st.textContent = `PDF maken mislukt: ${err.message || err}`;
  } finally {
    pdfBusy = false;
    btn.disabled = false;
  }
}

async function pdfFromDir() {
  if (!dir) {
    if (canPick && !params.get('testmap')) return toast('Kies eerst de map met de foto\'s');
    return $('#pdf-files').click();   // Safari: zelf de foto's kiezen
  }
  const list = await readDir(dir);
  if (!list.length) return toast('Er staan nog geen foto\'s in deze map');
  const files = [];
  for (const s of list) files.push({ name: s.name, blob: await (await dir.getFileHandle(s.name)).getFile() });
  makeBookPdf(files, dir.name);
}

$('#pdf-go').addEventListener('click', pdfFromDir);
$('#pdf-files').addEventListener('change', (e) => {
  const files = [...e.target.files].sort((a, b) => a.name.localeCompare(b.name, 'nl', { numeric: true }))
    .map(f => ({ name: f.name, blob: f }));
  e.target.value = '';
  makeBookPdf(files, 'Boek');
});

/* ---------- Bediening ---------- */

$('#map-pick').addEventListener('click', pickDir);
$('#turn').addEventListener('click', turn);
$('#auto').addEventListener('click', toggleAuto);
$('#shoot').addEventListener('click', shoot);
$('#undo').addEventListener('click', undo);
document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input, textarea')) return;
  // Een knop die nog focus heeft zou anders ook op de spatiebalk reageren.
  if (document.activeElement && document.activeElement.tagName === 'BUTTON') document.activeElement.blur();
  if (e.code === 'Space') { e.preventDefault(); shoot(); }
  else if (e.code === 'KeyA') toggleAuto();
  else if (e.code === 'KeyR') turn();
  else if (e.code === 'Backspace') { e.preventDefault(); undo(); }
});

$('#ver').textContent = self.APP_VERSION || '';
if (!canPick && !params.get('testmap')) nextN = +(localStorage.getItem('boekscanner-foto-volgende') || 1);
restoreDir().then(drawShots);

// Voor tests.
window.__foto = { withOrientation, makeBookPdf, pdfInfo, pdfOrder, get saved() { return saved; }, get dir() { return dir; } };
