// Test van "Maak PDF" op de foto-pagina: lampfoto's in een map → één pdf met nette pagina's.
// Gebruik (vanuit de hoofdmap):  node tests/run-pdf-test.mjs   (Node en Playwright nodig; pdftoppm optioneel)
// De map is de privémap van de browser (?testmap=1). Deel 1: k1 en k3 krijgen de draaiing van R
// (EXIF 6), de spreads met kolommen liggen al rechtop. Deel 2: drie echte foto's van Joris zonder R
// (het boek ligt een kwartslag gedraaid, één spread is bijna leeg): de app moet zelf draaien en splitsen.
// Deel 3: een spread op de verkeerde plek; de app zet hem terug op de paginanummers.
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { extname, join, normalize } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = process.cwd();
const out = join(root, 'tests/out');
await mkdir(out, { recursive: true });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png' };
const server = createServer(async (req, res) => {
  try {
    let p = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    if (!p.startsWith(root)) throw new Error('buiten repo');
    if (p.endsWith('/')) p += 'index.html';
    const body = await readFile(p);
    res.writeHead(200, { 'content-type': types[extname(p)] || 'application/octet-stream' });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
// Koppelserver bestaat niet in deze test (poort 9); de koppeling doet hier niet mee.
const BASE = `http://127.0.0.1:${port}/foto.html?testmap=1&peerhost=127.0.0.1:9`;

let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'OK  ' : 'FOUT'} ${what}`); if (!ok) failed++; };
const PHOTOS = [['k1', 6], ['k3', 6], ['spread-kolommen', 1], ['lamp-v23-p4', 1]];

const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
page.on('pageerror', e => { console.log('  pagina: ' + e.message); failed++; });
try {
  await page.goto(BASE);
  await page.waitForFunction(() => window.__foto && window.__foto.dir);
  for (let i = 0; i < PHOTOS.length; i++) {
    const [f, o] = PHOTOS[i];
    const b64 = (await readFile(join(root, `tests/fixtures/${f}.jpg`))).toString('base64');
    await page.evaluate(async ({ b64, o, name }) => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const deg = { 1: 0, 6: 90 }[o];
      const d = window.__foto.dir;
      const w = await (await d.getFileHandle(name, { create: true })).createWritable();
      await w.write(new Blob([window.__foto.withOrientation(bytes.buffer, deg)], { type: 'image/jpeg' }));
      await w.close();
    }, { b64, o, name: String(i + 1).padStart(4, '0') + '.jpg' });
  }
  const t0 = Date.now();
  await page.click('#pdf-go');
  // Blijft de pagina reageren terwijl de worker werkt?
  await page.waitForTimeout(500);
  const t1 = Date.now();
  await page.evaluate(() => 1);
  check(Date.now() - t1 < 300, `pagina blijft reageren tijdens pdf maken (${Date.now() - t1} ms)`);
  await page.waitForFunction(() => /Klaar|mislukt/.test(document.querySelector('#pdf-state').textContent), null, { timeout: 180000 });
  const state = await page.locator('#pdf-state').innerText();
  console.log('  ' + state + ` (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  check(/Klaar: testboek\.pdf \(8 pagina's/.test(state), 'pdf met 8 pagina\'s (4 foto\'s × 2)');
  const pdf = await page.evaluate(async () => {
    const f = await (await window.__foto.dir.getFileHandle('testboek.pdf')).getFile();
    const b = new Uint8Array(await f.arrayBuffer());
    let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s);
  });
  const file = join(out, 'testboek.pdf');
  await writeFile(file, Buffer.from(pdf, 'base64'));
  check(Buffer.from(pdf, 'base64').subarray(0, 5).toString() === '%PDF-', 'bestand is een pdf');
  try {
    const info = execFileSync('pdfinfo', [file]).toString();
    check(/Pages:\s+8/.test(info), 'pdfinfo leest 8 pagina\'s');
    execFileSync('pdftoppm', ['-r', '30', '-jpeg', file, join(out, 'pdf-pagina')]);
    check(true, 'pdftoppm kan alle pagina\'s tekenen (tests/out/pdf-pagina-*.jpg)');
  } catch (err) { console.log('  (pdfinfo/pdftoppm niet gebruikt: ' + String(err.message).split('\n')[0] + ')'); }

  // Deel 2: zelf draaien en de rug vinden, ook op een bijna lege spread.
  await page.evaluate(async () => {
    const d = window.__foto.dir;
    for await (const name of d.keys()) await d.removeEntry(name);
  });
  const REAL = ['foto-colofon', 'foto-bijna-leeg', 'foto-tekst'];   // de eerste foto geldt als omslag
  for (let i = 0; i < REAL.length; i++) {
    const b64 = (await readFile(join(root, `tests/fixtures/${REAL[i]}.jpg`))).toString('base64');
    await page.evaluate(async ({ b64, name }) => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const w = await (await window.__foto.dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(new Blob([bytes], { type: 'image/jpeg' })); await w.close();
    }, { b64, name: String(i + 1).padStart(4, '0') + '.jpg' });
  }
  await page.evaluate(() => { document.querySelector('#pdf-state').textContent = ''; });
  const t2 = Date.now();
  await page.click('#pdf-go');
  await page.waitForFunction(() => /Klaar|mislukt/.test(document.querySelector('#pdf-state').textContent) && !document.querySelector('#pdf-go').disabled, null, { timeout: 300000 });
  const state2 = await page.locator('#pdf-state').innerText();
  console.log('  ' + state2 + ` (${((Date.now() - t2) / 1000).toFixed(1)} s)`);
  const info = await page.evaluate(() => window.__foto.pdfInfo.map(i => ({ rot: i.rot, split: i.split, gx: i.gx })));
  check(info.length === 3 && info.every(i => i.rot === 270), `gedraaide foto's zelf rechtop gezet (${info.map(i => i.rot).join(', ')}°)`);
  check(/Klaar: testboek\.pdf \(6 pagina's/.test(state2), 'drie spreads → 6 pagina\'s, ook de bijna lege');
  check(info.every(i => i.gx > 0.38 && i.gx < 0.5), `rug op de goede plek (${info.map(i => i.gx && i.gx.toFixed(2)).join(', ')})`);

  // Deel 3: volgorde op paginanummers. p. 16–17 is per ongeluk als eerste gefotografeerd.
  await page.evaluate(async () => {
    const d = window.__foto.dir;
    for await (const name of d.keys()) await d.removeEntry(name);
  });
  const SHUF = ['foto-colofon', 'foto-p16', 'foto-p13', 'foto-tekst'];
  for (let i = 0; i < SHUF.length; i++) {
    const b64 = (await readFile(join(root, `tests/fixtures/${SHUF[i]}.jpg`))).toString('base64');
    await page.evaluate(async ({ b64, name }) => {
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const w = await (await window.__foto.dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(new Blob([bytes], { type: 'image/jpeg' })); await w.close();
    }, { b64, name: String(i + 1).padStart(4, '0') + '.jpg' });
  }
  await page.evaluate(() => { document.querySelector('#pdf-state').textContent = ''; });
  await page.click('#pdf-go');
  await page.waitForFunction(() => /Klaar|mislukt/.test(document.querySelector('#pdf-state').textContent) && !document.querySelector('#pdf-go').disabled, null, { timeout: 300000 });
  const state3 = await page.locator('#pdf-state').innerText();
  console.log('  ' + state3);
  const order = await page.evaluate(() => window.__foto.pdfOrder.join(' '));
  check(order === '0001.jpg 0003.jpg 0004.jpg 0002.jpg', `p. 16–17 op zijn plek gezet (${order})`);
  check(/0002\.jpg \(p\. 16\) staat nu na 0004\.jpg/.test(state3), 'en dat staat in de melding');
} finally {
  await browser.close();
  server.close();
}
console.log(failed ? `\n${failed} fout(en)` : '\nAlles goed');
process.exit(failed ? 1 : 0);
