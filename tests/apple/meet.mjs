// Meet hoe goed Apple's herkenning (uitkomst van tests/apple/lees.js) de testpagina's leest,
// met dezelfde maat als tests/run-accuracy.mjs (Levenshtein op woordniveau).
// Gebruik: node tests/apple/meet.mjs apple-uitkomst.json   (SHOW=1 toont de fouten, ZONDER=1 zonder taalcorrectie)
// Pagina's en kolommen worden hier eenvoudig uit de regelposities afgeleid: rug = grootste lege
// strook in het midden, kolommen = lege stroken binnen een pagina, brede regels (koppen) scheiden blokken.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.cwd();
const data = JSON.parse(await readFile(process.argv[2] || 'apple-uitkomst.json', 'utf8'));
const refDir = join(root, 'tests/fixtures/referentie');
const refs = {};
for (const f of (await readdir(refDir)).filter(f => f.endsWith('.txt'))) {
  const m = f.match(/^(.+)-(\d)\.txt$/);
  (refs[m[1]] ||= {})[+m[2]] = await readFile(join(refDir, f), 'utf8');
}

const words = (s) => s
  .replace(/[-]/g, '')
  .replace(/(\p{L})[-­]\s*\n\s*(\p{Ll})/gu, '$1$2')
  .replace(/[‘’'"“”„«»()[\]{}.,;:!?…*#>|_•·–—]/g, ' ')
  .replace(/(^|\s)-(?=\s|$)/g, ' ')
  .split(/\s+/).filter(Boolean);

function align(ref, hyp) {
  const n = ref.length, m = hyp.length;
  const d = Array.from({ length: n + 1 }, (_, i) => { const r = new Uint32Array(m + 1); r[0] = i; return r; });
  for (let j = 0; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
  const errs = []; let i = n, j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) { if (ref[i - 1] !== hyp[j - 1]) errs.push(`${ref[i - 1]} → ${hyp[j - 1]}`); i--; j--; }
    else if (i > 0 && d[i][j] === d[i - 1][j] + 1) { errs.push(`${ref[i - 1]} → (weg)`); i--; }
    else { errs.push(`(extra) → ${hyp[j - 1]}`); j--; }
  }
  return { dist: d[n][m], errs: errs.reverse() };
}

// Grootste lege strook in de x-dekking tussen lo en hi (genormaliseerd).
function gaps(lines, lo, hi, bins = 400) {
  const cov = new Float32Array(bins);
  for (const l of lines) {
    const a = Math.max(0, Math.floor((l.x - lo) / (hi - lo) * bins)), b = Math.min(bins - 1, Math.floor((l.x + l.w - lo) / (hi - lo) * bins));
    for (let k = a; k <= b; k++) cov[k]++;
  }
  const runs = []; let s = -1;
  for (let k = 0; k <= bins; k++) {
    const empty = k < bins && cov[k] === 0;
    if (empty && s < 0) s = k;
    if (!empty && s >= 0) { runs.push({ a: lo + s / bins * (hi - lo), b: lo + k / bins * (hi - lo) }); s = -1; }
  }
  return runs;
}

function splitPages(lines) {
  // Rug: lege strook tussen 0,3 en 0,7 met de meeste regels aan weerszijden; regels die eroverheen lopen tellen niet.
  const narrow = lines.filter(l => l.w < 0.35);
  const cand = gaps(narrow, 0.3, 0.7).filter(g => g.b - g.a > 0.003);
  let x = 0.5;
  if (cand.length) { const g = cand.reduce((p, g) => (g.b - g.a > p.b - p.a ? g : p)); x = (g.a + g.b) / 2; }
  const mid = l => l.x + l.w / 2;
  return [lines.filter(l => mid(l) < x), lines.filter(l => mid(l) >= x)];
}

function readOrder(lines) {
  if (!lines.length) return '';
  const lo = Math.min(...lines.map(l => l.x)), hi = Math.max(...lines.map(l => l.x + l.w));
  const W = hi - lo;
  const top = l => l.y + l.h;
  // Kolomgrenzen: lege stroken (van minstens 1% breed) in de dekking van niet-brede regels.
  const body = lines.filter(l => l.w < 0.6 * W);
  const bounds = gaps(body, lo, hi).filter(g => g.b - g.a > 0.01 * W && g.a > lo + 0.05 * W && g.b < hi - 0.05 * W).map(g => (g.a + g.b) / 2);
  const col = l => bounds.filter(b => l.x + l.w / 2 > b).length;
  const spans = l => bounds.some(b => l.x < b - 0.02 * W && l.x + l.w > b + 0.02 * W);
  const sorted = [...lines].sort((a, b) => top(b) - top(a));
  const out = []; let block = [];
  const flush = () => { block.sort((a, b) => col(a) - col(b) || top(b) - top(a)); out.push(...block); block = []; };
  for (const l of sorted) { if (bounds.length && spans(l)) { flush(); out.push(l); } else block.push(l); }
  flush();
  return out.map(l => l.t).filter(t => !/^\s*\d{1,4}\s*$/.test(t)).join('\n');
}

let tot = 0, totErr = 0, totMs = 0;
console.log(`macOS ${data.macos}; talen gebruikt: ${data.gebruikt.join(', ') || '(standaard)'}; Nederlands beschikbaar: ${data.talen.some(t => t.startsWith('nl')) ? 'ja' : 'nee'}`);
for (const f of data.fotos) {
  if (!refs[f.naam]) continue;
  if (f.fout) { console.log(`${f.naam}: FOUT ${f.fout}`); continue; }
  const run = process.env.ZONDER ? f.zonder : f.met;
  totMs += run.ms;
  const pages = Object.keys(refs[f.naam]).length > 1 || f.naam === 'm013' ? splitPages(run.lines) : [run.lines];
  for (const [pi, ref] of Object.entries(refs[f.naam])) {
    const got = readOrder(pages[pi - 1] || pages[0]);
    const r = words(ref), h = words(got);
    const { dist, errs } = align(r, h);
    tot += r.length; totErr += dist;
    console.log(`${f.naam} p${pi}: ${Math.max(0, 100 * (1 - dist / r.length)).toFixed(1)}%  (${dist} fouten op ${r.length} woorden)`);
    if (process.env.SHOW) console.log('     ' + errs.join(' | '));
    if (process.env.TEKST) console.log(got + '\n-----');
  }
}
console.log(`TOTAAL: ${(100 * (1 - totErr / tot)).toFixed(2)}%  (${totErr} fouten op ${tot} woorden, ${(totMs / 1000).toFixed(1)} s herkenning)`);
