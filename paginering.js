/* Boekscanner — de volgorde van de foto's controleren en zo nodig aanpassen met de paginanummers.
   Los van de pagina, zodat het in Node te testen is (tests/run-paginering-test.mjs).

   In: photos = [{ name, pages: [kandidaten, kandidaten?] }], per foto één of twee pagina's (links,
   rechts), per pagina de kandidaten uit ocr.pageNumbers: { n, conf, x, where, alone }.
   Uit: { order, numbers, moved, missing, dups, model }:
   - order: de nieuwe volgorde (indexen in photos);
   - numbers: per foto het nummer van de eerste pagina, of null;
   - moved: [{ name, n, after }] foto's die verplaatst zijn (nu na foto `after`, of vooraan: null);
   - missing: [{ from, to, after, before }] paginanummers die lijken te ontbreken;
   - dups: [[naam, naam]] foto's met dezelfde paginanummers.

   Voorzichtig: een foto verhuist alleen op een betrouwbaar nummer. Betrouwbaar is: links en rechts
   gelezen en precies één verschil (14 en 15), of één nummer dat Tesseract heel zeker leest. Alleen
   de foto's die uit de pas lopen verhuizen; foto's zonder betrouwbaar nummer (omslag, titelpagina,
   een hoofdstukbegin zonder nummer) blijven op hun plek. */

const MIN_CONF = 60, SURE_CONF = 80;

/** Waar staat het nummer op de pagina? side: 0 = linkerpagina, 1 = rechterpagina, null = losse pagina. */
function spot(c, side) {
  let zone;
  if (c.x > 0.4 && c.x < 0.6) zone = 'midden';
  else if (side == null) zone = c.x < 0.5 ? 'links' : 'rechts';
  else zone = (side === 0 ? c.x < 0.3 : c.x > 0.7) ? 'buiten' : 'binnen';
  return `${c.where}-${zone}`;
}

export function orderByPageNumbers(photos) {
  const sideOf = (p, k) => (p.pages.length === 2 ? k : null);
  // 1. Waar staan de nummers in dit boek? De plek die het vaakst voorkomt (boven/onder, hoek/midden).
  const votes = new Map();
  photos.forEach(p => p.pages.forEach((cs, k) => {
    const seen = new Set();
    for (const c of cs || []) {
      if (!c.alone || c.conf < MIN_CONF) continue;
      const s = spot(c, sideOf(p, k));
      if (seen.has(s)) continue;
      seen.add(s);
      votes.set(s, (votes.get(s) || 0) + 1);
    }
  }));
  const best = [...votes].sort((a, b) => b[1] - a[1])[0];
  const none = { order: photos.map((_, i) => i), numbers: photos.map(() => null), moved: [], missing: [], dups: [], model: null };
  if (!best || best[1] < 3) return none;
  const model = best[0];
  // Bij losse pagina's telt 'buiten' als links of rechts, afhankelijk van even/oneven; dat laten we los.
  const fits = (c, side) => {
    const s = spot(c, side);
    if (s === model) return true;
    if (side == null && model.endsWith('-buiten')) return s.startsWith(model.split('-')[0]) && !s.endsWith('midden');
    return false;
  };

  // 2. Per pagina het nummer op die plek (het zekerste), per foto het nummer van de eerste pagina.
  const pick = (cs, side) => (cs || []).filter(c => c.alone && c.conf >= MIN_CONF && fits(c, side)).sort((a, b) => b.conf - a.conf)[0] || null;
  const numbers = photos.map(p => {
    const [a, b] = p.pages.map((cs, k) => pick(cs, sideOf(p, k)));
    if (p.pages.length === 2) {
      if (a && b) return b.n === a.n + 1 ? { n: a.n, sure: true } : null;   // spreken elkaar tegen: niets doen
      if (a && a.conf >= SURE_CONF) return { n: a.n, sure: true };
      if (b && b.conf >= SURE_CONF) return { n: b.n - 1, sure: true };
      return (a || b) ? { n: a ? a.n : b.n - 1, sure: false } : null;
    }
    return a ? { n: a.n, sure: a.conf >= SURE_CONF } : null;
  });

  // 3. Welke foto's staan verkeerd? De foto's met een betrouwbaar nummer die buiten de langste reeks
  //    vallen die al op volgorde stond. Alleen die verhuizen, elk in zijn eentje; foto's zonder nummer
  //    (een titelpagina, een hoofdstukbegin) blijven waar ze waren.
  const anchors = [];
  for (let i = 0; i < photos.length; i++) if (numbers[i]?.sure) anchors.push(i);
  // Minder dan drie betrouwbare nummers: te weinig om op te vertrouwen.
  if (anchors.length < 3) return { ...none, numbers: numbers.map(x => (x ? x.n : null)), model };
  const keep = longestRun(anchors.map(i => numbers[i].n));
  const out = new Set(anchors.filter((_, k) => !keep.has(k)));
  const order = photos.map((_, i) => i).filter(i => !out.has(i));
  const moved = [];
  for (const i of [...out].sort((p, q) => numbers[p].n - numbers[q].n || p - q)) {
    // Direct na de foto met het grootste nummer dat kleiner of gelijk is; anders vóór het kleinste.
    const n = numbers[i].n;
    let at = -1;
    order.forEach((j, pos) => { if (numbers[j]?.sure && numbers[j].n <= n) at = pos; });
    if (at < 0) at = order.findIndex(j => numbers[j]?.sure) - 1;
    order.splice(at + 1, 0, i);
    moved.push({ name: photos[i].name, n, after: at >= 0 ? photos[order[at]].name : null });
  }

  // 4. Gaten en dubbele: tussen twee foto's met een nummer horen zoveel pagina's als er tussen zitten.
  const missing = [], dups = [];
  let last = -1, pages = 0;
  for (let pos = 0; pos < order.length; pos++) {
    const i = order[pos];
    if (numbers[i]?.sure) {
      if (last >= 0) {
        const a = numbers[order[last]].n, b = numbers[i].n, expect = a + pages;
        if (a === b) dups.push([photos[order[last]].name, photos[i].name]);
        else if (b > expect && b - expect < 100) missing.push({ from: expect, to: b - 1, after: photos[order[pos - 1]].name, before: photos[i].name });
      }
      last = pos; pages = 0;
    }
    if (last >= 0) pages += photos[i].pages.length;
  }
  return { order, numbers: numbers.map(x => (x ? x.n : null)), moved, missing, dups, model };
}

/** Indexen van een langste niet-dalende deelreeks (die blokken staan al goed). */
function longestRun(a) {
  const n = a.length, len = new Array(n).fill(1), prev = new Array(n).fill(-1);
  let bi = -1;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) if (a[j] <= a[i] && len[j] + 1 > len[i]) { len[i] = len[j] + 1; prev[i] = j; }
    if (bi < 0 || len[i] > len[bi]) bi = i;
  }
  const keep = new Set();
  for (let i = bi; i >= 0; i = prev[i]) keep.add(i);
  return keep;
}

/** Korte melding in gewone taal. */
export function describe(r) {
  const parts = [];
  if (r.moved.length) parts.push('Volgorde aangepast op de paginanummers: ' + r.moved.map(m =>
    `${m.name} (p. ${m.n}) staat nu ${m.after ? `na ${m.after}` : 'vooraan'}`).join('; ') + '.');
  if (r.missing.length) parts.push('Lijkt te ontbreken: ' + r.missing.map(g =>
    `p. ${g.from}${g.to > g.from ? `–${g.to}` : ''} (tussen ${g.after} en ${g.before})`).join('; ') + '.');
  if (r.dups.length) parts.push('Dubbel: ' + r.dups.map(d => `${d[0]} en ${d[1]}`).join('; ') + ' hebben dezelfde paginanummers.');
  return parts.join(' ');
}
