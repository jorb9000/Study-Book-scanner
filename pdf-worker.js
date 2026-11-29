/* Boekscanner — van een lampfoto twee nette pagina's maken, voor de pdf. Draait in een worker,
   zodat de pagina blijft reageren.
   Per foto: de draaiing uit de foto volgen (EXIF, zoals ingesteld met R) plus een extra kwartslag
   als de app zelf ziet dat het boek gedraaid ligt, de bedrukte delen zoeken, recht leggen,
   splitsen bij de rug (de lege strook tussen de twee tekstblokken), en het papier gelijkmatig wit
   maken (de lichtvlek en het warme lamplicht eruit), in kleur zodat foto's en grafieken blijven.
   Opdrachten:
   { id, op: 'probe', blob } → { id, horizontal, sample }: lopen de regels horizontaal? sample is
     een verkleinde foto met de regels horizontaal, om te laten lezen welke kant boven is.
   { id, blob, split, rot, hint } → { id, pages: [{blob,w,h}…], info } of { id, error }.
     rot: extra draaiing met de klok mee (0/90/180/270). hint: info van de vorige foto (rug en
     paginakaders als fractie), voor een lege pagina of een foto waar de rug niet te zien is. */

import { normalizeLight, estimateSkew, bookCrop, findGutter, cropX } from './scan.js';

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

/** Per vakje: staat er tekst? Op het gelijkgetrokken beeld. Letters geven veel overgangen
    donker↔licht, in rijen of (bij een gedraaid boek) in kolommen; de rand van de lampkap, een hand
    of het donkere bureau maar één of geen. Zo tellen alleen de bedrukte delen van de pagina mee. */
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
    let tr = 0, tc = 0;
    for (let d = 0; d < PB; d++) {
      const r = (y * PB + d) * W + x * PB;
      let prev = g[r] < 140;
      for (let e = 1; e < PB; e++) { const v = g[r + e] < 140; if (v !== prev) { tr++; prev = v; } }
      const c = y * PB * W + x * PB + d;
      prev = g[c] < 140;
      for (let e = 1; e < PB; e++) { const v = g[c + e * W] < 140; if (v !== prev) { tc++; prev = v; } }
    }
    m[y * w + x] = Math.max(tr, tc) >= 24 ? 1 : 0;
  }
  return { m, w, h };
}

/** Lopen de tekstregels horizontaal? Per stuk tekst: tussen regels zijn hele rijen leeg, terwijl
    elke kolom door meerdere regels gaat. Dus het rijprofiel schommelt veel sterker dan het kolomprofiel. */
function linesHorizontal({ g, W }, { m, w, h }) {
  const T = 6;   // stukken van 6×6 vakjes
  let vote = 0, n = 0;
  const rs = new Float32Array(T * PB), cs = new Float32Array(T * PB);
  const cv = (a) => { let s = 0, q = 0; for (const v of a) { s += v; q += v * v; } const mu = s / a.length; return mu > 0.5 ? (q / a.length - mu * mu) / (mu * mu) : 0; };
  for (let ty = 0; ty + T <= h; ty += T) for (let tx = 0; tx + T <= w; tx += T) {
    let k = 0;
    for (let y = ty; y < ty + T; y++) for (let x = tx; x < tx + T; x++) k += m[y * w + x];
    if (k < T * T * 0.7) continue;
    rs.fill(0); cs.fill(0);
    for (let y = 0; y < T * PB; y++) for (let x = 0; x < T * PB; x++) {
      if (g[(ty * PB + y) * W + tx * PB + x] < 140) { rs[y]++; cs[x]++; }
    }
    const a = cv(rs), b = cv(cs);
    if (a + b > 0) { vote += Math.log((a + 1e-3) / (b + 1e-3)); n++; }
  }
  return { horizontal: vote >= 0, sure: n >= 3 && Math.abs(vote) / n > 0.3 };
}

/** Van het zwaartepunt naar buiten zolang er inkt is; witregels en ruimte tussen kolommen mogen. */
function extent(prof, from, to, minFrac, gap) {
  let s = 0, sw = 0;
  for (let i = from; i < to; i++) if (prof[i] >= minFrac) { s += i * prof[i]; sw += prof[i]; }
  if (!sw) return null;
  let start = Math.round(s / sw);
  // Het zwaartepunt kan in een lege strook vallen (de rug tussen twee pagina's): naar de dichtstbijzijnde inkt.
  for (let d = 0; d < to - from; d++) {
    if (start - d >= from && prof[start - d] >= minFrac) { start -= d; break; }
    if (start + d < to && prof[start + d] >= minFrac) { start += d; break; }
  }
  let a = start, b = start;
  for (let i = start, last = start; i >= from; i--) { if (prof[i] >= minFrac) { a = i; last = i; } else if (last - i > gap) break; }
  for (let i = start, last = start; i < to; i++) { if (prof[i] >= minFrac) { b = i; last = i; } else if (i - last > gap) break; }
  return [a, b + 1];
}

const rowProfile = ({ m, w, h }, c0, c1, out = new Float32Array(h)) => {
  for (let y = 0; y < h; y++) { let n = 0; for (let x = c0; x < c1; x++) n += m[y * w + x]; out[y] = n / Math.max(1, c1 - c0); }
  return out;
};
const colProfile = ({ m, w }, r0, r1, out = new Float32Array(w)) => {
  for (let x = 0; x < w; x++) { let n = 0; for (let y = r0; y < r1; y++) n += m[y * w + x]; out[x] = n / Math.max(1, r1 - r0); }
  return out;
};

/** Het tekstblok binnen de kolommen [c0, c1) (in vakjes): { x0, x1, y0, y1 } in vakjes, of null. */
function textBlock(ink, c0, c1) {
  const { w, h } = ink;
  const ry = extent(rowProfile(ink, c0, c1), 0, h, 0.04, Math.round(h * 0.15));
  if (!ry) return null;
  const rx = extent(colProfile(ink, ry[0], ry[1]), c0, c1, 0.04, Math.round((c1 - c0) * 0.12));
  if (!rx) return null;
  // Rijen nog eens, nu alleen binnen de gevonden kolommen (een lampkap naast de pagina telt niet mee).
  const ry2 = extent(rowProfile(ink, rx[0], rx[1]), 0, h, 0.04, Math.round(h * 0.15)) || ry;
  if ((rx[1] - rx[0]) * (ry2[1] - ry2[0]) < 12) return null;
  return { x0: rx[0], x1: rx[1], y0: ry2[0], y1: ry2[1] };
}

/** De rug. Eerst zoals de herkenning hem zoekt (de schaduwgoot tussen de pagina's), maar alleen als
    die in een lege strook tussen tekst ligt (niet in de lampkap ernaast). Anders de breedste lege
    strook in het midden van alle tekst. Geeft x in vakjes, of null. */
function findSpine(ink, photo, norm, hintX = null) {
  const cand = [];
  const g = gutterOld(photo, norm);
  if (g != null) {
    const { w, h } = ink;
    const ry = extent(rowProfile(ink, 0, w), 0, h, 0.04, Math.round(h * 0.15));
    if (ry) {
      const cols = colProfile(ink, ry[0], ry[1]);
      const all = extent(cols, 0, w, 0.04, Math.round(w * 0.15));
      const c = g / PB;
      if (all && c > all[0] + (all[1] - all[0]) * 0.2 && c < all[1] - (all[1] - all[0]) * 0.2) {
        // Bij de rug weinig tekst (een dal in het kolomprofiel), al loopt de goot vaak wat krom.
        const inSpan = Array.from(cols.subarray(all[0], all[1])).sort((p, q) => p - q);
        const med = inSpan[Math.floor(inSpan.length / 2)];
        let low = Infinity;
        for (let x = Math.floor(c) - 2; x <= Math.ceil(c) + 2; x++) if (x >= 0 && x < w) low = Math.min(low, cols[x]);
        const empty = low < med * 0.5;
        const L = textBlock(ink, all[0], Math.floor(c)), R = textBlock(ink, Math.ceil(c), all[1]);
        if (empty && L && R) cand.push(c);
      }
    }
  }
  const s = inkSpine(ink);
  if (s != null) cand.push(s);
  if (!cand.length) return null;
  // Hetzelfde boek onder dezelfde lamp: de rug ligt waar hij op de vorige foto's lag.
  if (hintX != null) cand.sort((p, q) => Math.abs(p - hintX) - Math.abs(q - hintX));
  return cand[0];
}

/** De rug zoals scan.js hem vindt: op het boek ongeveer (bookCrop), de schaduw en de lege goot. */
function gutterOld(photo, norm) {
  const bb = bookCrop(photo);
  let x0 = 0, x1 = photo.W;
  if (bb) {
    const ex = bb.w * 0.05;
    const a0 = Math.max(0, Math.round(bb.x - ex)), a1 = Math.min(photo.W, Math.round(bb.x + bb.w + ex));
    if (a1 - a0 < photo.W * 0.95) { x0 = a0; x1 = a1; }
  }
  const inBook = (im) => (x0 > 0 || x1 < im.W ? cropX(im, x0, x1) : im);
  const book = inBook(norm);
  if (book.W <= book.H * 0.9) return null;
  const inner = findGutter(book, inBook(photo), true);
  return inner ? x0 + inner : null;
}

/** De breedste lege strook tussen twee tekstblokken, ergens in het midden van alle tekst. */
function inkSpine(ink) {
  const { w, h } = ink;
  const ry = extent(rowProfile(ink, 0, w), 0, h, 0.04, Math.round(h * 0.15));
  if (!ry) return null;
  const cols = colProfile(ink, ry[0], ry[1]);
  const all = extent(cols, 0, w, 0.04, Math.round(w * 0.15));
  if (!all) return null;
  const [a, b] = all, span = b - a;
  let best = null;
  for (let x = a; x < b;) {
    if (cols[x] >= 0.03) { x++; continue; }
    let e = x; while (e < b && cols[e] < 0.03) e++;
    const mid = (x + e) / 2;
    if (mid > a + span * 0.2 && mid < b - span * 0.2 && (!best || e - x > best.len)) best = { mid, len: e - x };
    x = e;
  }
  // Minstens twee vakjes leeg en aan beide kanten een blok tekst van formaat.
  if (!best || best.len < 2) return null;
  const left = textBlock(ink, a, Math.floor(best.mid)), right = textBlock(ink, Math.ceil(best.mid), b);
  if (!left || !right) return null;
  if (left.x1 - left.x0 < span * 0.2 || right.x1 - right.x0 < span * 0.2) return null;
  return best.mid;
}

/** Kader om de bedrukte pagina, met witte marge, in pixels van het analysebeeld. */
function boxAround(t, p0, p1, H, side) {
  const bw = (t.x1 - t.x0) * PB, bh = (t.y1 - t.y0) * PB;
  const mx = bw * 0.1, my = bh * 0.08;
  let x = t.x0 * PB - mx, x2 = t.x1 * PB + mx;
  if (side === 'right') x2 = p1;      // rug rechts: tot de rug
  if (side === 'left') x = p0;        // rug links: vanaf de rug
  x = Math.max(p0, x); x2 = Math.min(p1, x2);
  const y = Math.max(0, t.y0 * PB - my), y2 = Math.min(H, t.y1 * PB + my);
  return { x, y, w: x2 - x, h: y2 - y };
}

function rotated(bmp, rot) {
  if (!rot) return bmp;
  const q = rot % 180 !== 0;
  const c = new OffscreenCanvas(q ? bmp.height : bmp.width, q ? bmp.width : bmp.height);
  const g = c.getContext('2d');
  g.translate(c.width / 2, c.height / 2);
  g.rotate(rot * Math.PI / 180);
  g.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
  return c;
}

async function analyse(blob, rot) {
  // Draaiing uit de foto volgen (EXIF), zoals Finder en Voorvertoning hem ook laten zien.
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const src = rotated(bmp, rot);
  const W = src.width, H = src.height;
  const k = Math.min(1, ANALYSE / Math.max(W, H));
  const a = new OffscreenCanvas(Math.round(W * k), Math.round(H * k));
  a.getContext('2d').drawImage(src, 0, 0, a.width, a.height);
  const photo = grayOf(a);
  const norm = normalizeLight(photo);
  const ink = inkMask(norm, photo);
  return { bmp, src, k, a, photo, norm, ink };
}

async function probe(blob) {
  const { bmp, a, norm, ink } = await analyse(blob, 0);
  const d = linesHorizontal(norm, ink);
  bmp.close();
  const s = d.horizontal ? a : rotated(a, 90);
  return { ...d, sample: await s.convertToBlob({ type: 'image/jpeg', quality: 0.9 }) };
}

async function onePhoto(blob, split, rot = 0, hint = null) {
  const { bmp, src, k, photo, norm, ink } = await analyse(blob, rot);
  const W = photo.W, H = photo.H;

  // Scheefstand op het stuk met tekst.
  const all = textBlock(ink, 0, ink.w);
  let angle = 0;
  if (all) {
    const x0 = all.x0 * PB, x1 = all.x1 * PB, y0 = all.y0 * PB, y1 = all.y1 * PB;
    const g = new Uint8ClampedArray((x1 - x0) * (y1 - y0));
    for (let y = y0; y < y1; y++) g.set(norm.g.subarray(y * W + x0, y * W + x1), (y - y0) * (x1 - x0));
    const s = estimateSkew({ g, W: x1 - x0, H: y1 - y0 });
    angle = Math.abs(s) >= 0.3 && Math.abs(s) <= 6 ? s : 0;
  }

  // Rug: de lege strook tussen twee tekstblokken; anders (een lege of bijna lege pagina) waar hij
  // op een eerdere foto zat: de lamp en het boek staan vast.
  let gx = null, fromHint = false, usedHint = false;
  if (split) {
    const s = findSpine(ink, photo, norm, hint?.gx != null ? hint.gx * W / PB : null);
    if (s != null) gx = s * PB;
    else if (hint?.gx != null) {
      // Behalve als er duidelijk één losse staande pagina ligt.
      const hx = hint.gx * W;
      const oneSide = !all || all.x1 * PB <= hx + 2 * PB || all.x0 * PB >= hx - 2 * PB;
      const single = all && !oneSide && (all.y1 - all.y0) > (all.x1 - all.x0) * 1.1 && (all.x1 - all.x0) * PB < (hint.left?.w || 1) * W * 1.3;
      if (!single) { gx = hx; fromHint = true; }
    }
  }
  const fr = (b) => b && ({ x: b.x / W, y: b.y / H, w: b.w / W, h: b.h / H });
  const px = (b) => ({ x: b.x * W, y: b.y * H, w: b.w * W, h: b.h * H });
  let parts;
  if (gx == null) {
    parts = [all ? boxAround(all, 0, W, H, null) : (hint?.single ? px(hint.single) : { x: 0, y: 0, w: W, h: H })];
  } else {
    const c = Math.round(gx / PB);
    const L = textBlock(ink, 0, c), R = textBlock(ink, c, ink.w);
    let lb = L && boxAround(L, 0, gx, H, 'right'), rb = R && boxAround(R, gx, W, H, 'left');
    // Lege pagina: het kader van de vorige foto, of gespiegeld van de buurpagina.
    const mirror = (b) => ({ x: 2 * gx - (b.x + b.w), y: b.y, w: b.w, h: b.h });
    const fromPrev = (b) => { const r = px(b); r.x += gx - hint.gx * W; return r; };   // mee met de rug
    // Een pagina met weinig tekst (titel, motto, hoofdstukbegin) geeft een te klein kader. De lamp en
    // het boek staan vast, dus dan het kader van een eerdere volle foto, meegeschoven met de rug.
    const small = (b, ref) => b && ref && (b.h < ref.h * 0.8 || b.w < ref.w * 0.7);
    // Alleen als de rug ongeveer op dezelfde plek ligt (hetzelfde boek, niet verschoven).
    if (hint?.gx != null && hint.left && hint.right && Math.abs(hint.gx * W - gx) < W * 0.06) {
      const rl = fromPrev(hint.left), rr = fromPrev(hint.right);
      if (!lb || small(lb, rl)) { lb = rl; usedHint = true; }
      if (!rb || small(rb, rr)) { rb = rr; usedHint = true; }
    }
    if (!lb) lb = rb ? mirror(rb) : { x: 0, y: 0, w: gx, h: H };
    if (!rb) rb = mirror(lb);
    const clip = (b, p0, p1) => { const x = Math.max(p0, b.x), x2 = Math.min(p1, b.x + b.w); return { x, y: Math.max(0, b.y), w: Math.max(PB, x2 - x), h: Math.min(H, b.y + b.h) - Math.max(0, b.y) }; };
    parts = [clip(lb, 0, gx), clip(rb, gx, W)];
  }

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
    g.drawImage(src, -(sx + sw / 2), -(sy + sh / 2));
    g.restore();
    whiten(g, c.width, c.height);
    pages.push({ blob: await c.convertToBlob({ type: 'image/jpeg', quality: QUALITY }), w: c.width, h: c.height });
  }
  bmp.close();
  const info = {
    split: gx != null, spineGuessed: fromHint, usedHint, ar: W / H, angle: Math.round(angle * 10) / 10,
    gx: gx == null ? null : gx / W,
    left: gx != null ? fr(parts[0]) : null, right: gx != null ? fr(parts[1]) : null, single: gx == null ? fr(parts[0]) : null,
  };
  return { pages, info };
}

self.onmessage = async (e) => {
  const { id, op, blob, split, rot, hint } = e.data;
  try {
    if (op === 'probe') return self.postMessage({ id, ...(await probe(blob)) });
    const r = await onePhoto(blob, split !== false, rot || 0, hint || null);
    self.postMessage({ id, ...r });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
