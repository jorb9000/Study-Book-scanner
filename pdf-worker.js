/* Boekscanner — van een lampfoto twee nette pagina's maken, voor de pdf. Draait in een worker,
   zodat de pagina blijft reageren.
   Per foto: de draaiing uit de foto volgen (EXIF, zoals ingesteld met R), het boek zoeken,
   recht leggen, splitsen bij de rug, en het papier gelijkmatig wit maken (de lichtvlek en het
   warme lamplicht eruit), in kleur zodat foto's en grafieken blijven zoals ze zijn.
   Bericht in: { id, blob, split }. Bericht uit: { id, pages: [Blob…], info } of { id, error }. */

import { normalizeLight, bookCrop, estimateSkew, findGutter, cropX } from './scan.js';

const ANALYSE = 2200;      // lange zijde voor het zoeken (zoals de herkenning op de telefoon)
const OUT_MAX = 2600;      // lange zijde van een pagina in de pdf (ruim 220 dpi bij een A5-boek)
const QUALITY = 0.82;

function grayOf(canvas) {
  const W = canvas.width, H = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const g = new Uint8ClampedArray(W * H);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
  return { g, W, H };
}

/** Kleurbeeld: het papier per kleur gelijk trekken naar wit (lamplicht, schaduw, lichtvlek). */
function whiten(ctx, W, H) {
  const id = ctx.getImageData(0, 0, W, H), d = id.data;
  const B = Math.max(16, Math.round(Math.max(W, H) / 40));       // vakje voor de achtergrond
  const bw = Math.ceil(W / B), bh = Math.ceil(H / B);
  const bg = [new Float32Array(bw * bh), new Float32Array(bw * bh), new Float32Array(bw * bh)];
  const hist = new Uint32Array(256 * 3);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    hist.fill(0);
    let n = 0;
    for (let y = by * B; y < Math.min(H, by * B + B); y += 2) for (let x = bx * B; x < Math.min(W, bx * B + B); x += 2) {
      const i = (y * W + x) * 4;
      hist[d[i]]++; hist[256 + d[i + 1]]++; hist[512 + d[i + 2]]++; n++;
    }
    // Het papier is het lichte deel: 90e percentiel per kleur (tekst valt daar buiten).
    for (let c = 0; c < 3; c++) {
      let k = n * 0.9, v = 0;
      for (; v < 255 && k > 0; v++) k -= hist[c * 256 + v];
      bg[c][by * bw + bx] = Math.max(v, 40);
    }
  }
  // Uitschieters (een plaat of zwart vlak in een vakje) gladstrijken: per vakje het maximum van de buren
  // nemen en dat licht vervagen, zodat foto's niet ineens opgehelderd worden.
  for (const m of bg) {
    const t = Float32Array.from(m);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      let mx = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy >= 0 && yy < bh && xx >= 0 && xx < bw) mx = Math.max(mx, t[yy * bw + xx]);
      }
      m[y * bw + x] = mx;
    }
  }
  const T = 248;
  for (let y = 0; y < H; y++) {
    const fy = Math.min(bh - 1.001, Math.max(0, y / B - 0.5)), y0 = fy | 0, wy = fy - y0;
    for (let x = 0; x < W; x++) {
      const fx = Math.min(bw - 1.001, Math.max(0, x / B - 0.5)), x0 = fx | 0, wx = fx - x0;
      const a = y0 * bw + x0, b = a + 1, c = a + bw, e = c + 1;
      const i = (y * W + x) * 4;
      for (let k = 0; k < 3; k++) {
        const m = bg[k];
        const v = (m[a] * (1 - wx) + m[b] * wx) * (1 - wy) + (m[c] * (1 - wx) + m[e] * wx) * wy;
        d[i + k] = Math.min(255, d[i + k] * T / v);
      }
    }
  }
  ctx.putImageData(id, 0, 0);
}

/* ---------- De bedrukte pagina vinden ---------- */

const PB = 16;   // vakjesgrootte, in pixels van het analysebeeld

/** Per vakje: staat er tekst of een plaat? Op het gelijkgetrokken beeld. Letters geven veel
    overgangen donker↔licht per rij; de rand van de lampkap, een hand of het donkere bureau maar
    één of geen. Zo tellen alleen de bedrukte delen van de pagina mee. */
function inkMask({ g, W, H }, photo) {
  const w = Math.floor(W / PB), h = Math.floor(H / PB);
  // Hoe licht het papier is: het lichtste deel van de foto. Bureau, lampkap en hand zijn veel donkerder.
  const lum = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0;
    for (let dy = 0; dy < PB; dy += 4) for (let dx = 0; dx < PB; dx += 4) s = Math.max(s, photo.g[(y * PB + dy) * W + x * PB + dx]);
    lum[y * w + x] = s;
  }
  const sorted = Float32Array.from(lum).sort();
  const minLum = sorted[Math.floor(sorted.length * 0.95)] * 0.35;
  const m = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (lum[y * w + x] < minLum) continue;
    let t = 0;
    for (let dy = 0; dy < PB; dy++) {
      const r = (y * PB + dy) * W + x * PB;
      let prev = g[r] < 140;
      for (let dx = 1; dx < PB; dx++) { const d = g[r + dx] < 140; if (d !== prev) { t++; prev = d; } }
    }
    m[y * w + x] = t >= 24 ? 1 : 0;
  }
  return { m, w, h };
}

/** Van het zwaartepunt naar buiten zolang er inkt is; witregels en ruimte tussen kolommen mogen. */
function extent(prof, from, to, minFrac, gap) {
  let s = 0, sw = 0;
  for (let i = from; i < to; i++) if (prof[i] >= minFrac) { s += i * prof[i]; sw += prof[i]; }
  if (!sw) return null;
  const start = Math.round(s / sw);
  let a = start, b = start;
  for (let i = start, last = start; i >= from; i--) { if (prof[i] >= minFrac) { a = i; last = i; } else if (last - i > gap) break; }
  for (let i = start, last = start; i < to; i++) { if (prof[i] >= minFrac) { b = i; last = i; } else if (i - last > gap) break; }
  return [a, b + 1];
}

/** Rechthoek om de bedrukte pagina binnen [p0, p1), met een witte marge. side: waar de rug ligt. */
function pageBox({ m, w, h }, p0, p1, side) {
  const c0 = Math.max(0, Math.floor(p0 / PB)), c1 = Math.min(w, Math.ceil(p1 / PB));
  const whole = { x: p0, y: 0, w: p1 - p0, h: h * PB };
  const rows = new Float32Array(h), cols = new Float32Array(w);
  for (let y = 0; y < h; y++) { let n = 0; for (let x = c0; x < c1; x++) n += m[y * w + x]; rows[y] = n / Math.max(1, c1 - c0); }
  const ry = extent(rows, 0, h, 0.04, Math.round(h * 0.15));
  if (!ry) return whole;
  for (let x = c0; x < c1; x++) { let n = 0; for (let y = ry[0]; y < ry[1]; y++) n += m[y * w + x]; cols[x] = n / Math.max(1, ry[1] - ry[0]); }
  const rx = extent(cols, c0, c1, 0.04, Math.round((c1 - c0) * 0.12));
  if (!rx) return whole;
  // Rijen nog eens, nu alleen binnen de gevonden kolommen (een lampkap naast de pagina telt niet mee).
  for (let y = 0; y < h; y++) { let n = 0; for (let x = rx[0]; x < rx[1]; x++) n += m[y * w + x]; rows[y] = n / Math.max(1, rx[1] - rx[0]); }
  const ry2 = extent(rows, 0, h, 0.04, Math.round(h * 0.15)) || ry;
  const bw = (rx[1] - rx[0]) * PB, bh = (ry2[1] - ry2[0]) * PB;
  const mx = bw * 0.1, my = bh * 0.08;
  let x = rx[0] * PB - mx, x2 = rx[1] * PB + mx;
  if (side === 'right') x2 = p1;      // rug rechts: tot de rug
  if (side === 'left') x = p0;        // rug links: vanaf de rug
  x = Math.max(p0, x); x2 = Math.min(p1, x2);
  const y = Math.max(0, ry2[0] * PB - my), y2 = Math.min(h * PB, ry2[1] * PB + my);
  return { x, y, w: x2 - x, h: y2 - y };
}

async function onePhoto(blob, split) {
  // Draaiing uit de foto volgen (EXIF), zoals Finder en Voorvertoning hem ook laten zien.
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const W = bmp.width, H = bmp.height;
  const k = Math.min(1, ANALYSE / Math.max(W, H));
  const a = new OffscreenCanvas(Math.round(W * k), Math.round(H * k));
  a.getContext('2d').drawImage(bmp, 0, 0, a.width, a.height);
  const photo = grayOf(a);
  const norm = normalizeLight(photo);

  // Het boek ongeveer (alleen om de rug en de scheefstand te zoeken; knippen gebeurt op het papier).
  const bb = bookCrop(photo);
  let x0 = 0, x1 = photo.W;
  if (bb) {
    const ex = bb.w * 0.05;
    const a0 = Math.max(0, Math.round(bb.x - ex)), a1 = Math.min(photo.W, Math.round(bb.x + bb.w + ex));
    if (a1 - a0 < photo.W * 0.95) { x0 = a0; x1 = a1; }
  }
  const inBook = (im) => (x0 > 0 || x1 < im.W ? cropX(im, x0, x1) : im);
  const book = inBook(norm);
  let angle = 0, gx = null;
  if (book.W > book.H * 0.9) {
    const s = estimateSkew(book);
    angle = Math.abs(s) >= 0.3 && Math.abs(s) <= 6 ? s : 0;
    if (split) {
      const inner = findGutter(book, inBook(photo), true);
      if (inner) gx = x0 + inner;
    }
  }
  // De bedrukte pagina's met een witte marge; bureau, lampkap en hand vallen weg.
  const ink = inkMask(norm, photo);
  const parts = gx == null ? [pageBox(ink, 0, photo.W, null)] : [pageBox(ink, 0, gx, 'right'), pageBox(ink, gx, photo.W, 'left')];
  const pages = [];
  for (const b of parts) {
    const sx = b.x / k, sw = b.w / k, sy = b.y / k, sh = b.h / k;
    const f = Math.min(1, OUT_MAX / Math.max(sw, sh));
    const c = new OffscreenCanvas(Math.round(sw * f), Math.round(sh * f));
    const g = c.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.imageSmoothingQuality = 'high';
    // Recht leggen: draaien om het midden van dit stuk (de hoek van het hele boek).
    g.save();
    g.translate(c.width / 2, c.height / 2);
    g.rotate(-angle * Math.PI / 180);
    g.scale(f, f);
    g.drawImage(bmp, -(sx + sw / 2), -(sy + sh / 2));
    g.restore();
    whiten(g, c.width, c.height);
    pages.push({ blob: await c.convertToBlob({ type: 'image/jpeg', quality: QUALITY }), w: c.width, h: c.height });
  }
  bmp.close();
  return { pages, info: { split: gx != null, angle: Math.round(angle * 10) / 10 } };
}

self.onmessage = async (e) => {
  const { id, blob, split } = e.data;
  try {
    const r = await onePhoto(blob, split !== false);
    self.postMessage({ id, ...r });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
