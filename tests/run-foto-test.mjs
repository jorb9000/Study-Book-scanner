// Test van de fotomodus: opnames van de lamp als losse foto's in een map, met paginanummers in de naam.
// Gebruik (vanuit de hoofdmap):  npm i --no-save peer  &&  node tests/run-foto-test.mjs
// Nodig: Node, Playwright, ffmpeg en het npm-pakket `peer`. Hergebruikt het nepcamerabeeld van run-flow-test.
// De mapkiezer van Chrome kan Playwright niet bedienen; daarom geven we de app een map in de
// browseropslag (OPFS). Die werkt met dezelfde bestands-API als een echte map op de Mac.
import { createServer } from 'node:http';
import { readFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { extname, join, normalize } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const { PeerServer } = require('peer');

const root = process.cwd();
const out = join(root, 'tests/out');
await mkdir(out, { recursive: true });
const cam = join(out, 'camera.mjpeg');
if (!await stat(cam).catch(() => null)) {
  const parts = [];
  for (const f of ['k1', 'k3']) {
    const p = join(out, `${f}.mjpeg`);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-loop', '1', '-i', join(root, `tests/fixtures/${f}.jpg`), '-frames:v', '120', '-vf', 'transpose=2,format=yuvj420p', '-q:v', '7', p]);
    parts.push(await readFile(p));
  }
  await writeFile(cam, Buffer.concat(parts));
}

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.gz': 'application/gzip', '.wasm': 'application/wasm', '.txt': 'text/plain', '.webmanifest': 'application/manifest+json' };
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
const peerPort = port + 1;
const peer = PeerServer({ port: peerPort, host: '127.0.0.1', path: '/' });
const BASE = `http://127.0.0.1:${port}/?peerhost=127.0.0.1:${peerPort}`;

const log = (...a) => console.log(...a);
let failed = 0;
const check = (ok, what) => { log(`${ok ? 'OK  ' : 'FOUT'} ${what}`); if (!ok) failed++; };

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${cam}`] });
const deskCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
// Mapkiezer vervangen door een map in de browseropslag.
await deskCtx.addInitScript(() => {
  window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Inleiding psychologie', { create: true });
});
const desk = await deskCtx.newPage();
const lamp = await (await browser.newContext({ viewport: { width: 844, height: 390 }, permissions: ['camera'] })).newPage();
for (const [n, p] of [['computer', desk], ['iphone', lamp]]) p.on('pageerror', e => { log(`  ${n}: ${e.message}`); failed++; });

/** Alle bestanden in de testmap: { 'sub/naam': grootte }. */
const files = () => desk.evaluate(async () => {
  for (let tries = 0; ; tries++) { try { return await walkAll(); } catch (e) { if (tries > 5) throw e; await new Promise(r => setTimeout(r, 200)); } }
  async function walkAll() {
  const out = {};
  const rootDir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Inleiding psychologie', { create: true });
  const walk = async (dir, pre) => {
    for await (const [name, h] of dir.entries()) {
      if (h.kind === 'directory') await walk(h, pre + name + '/');
      // Tijdelijke bestanden van Chrome (.crswap) overslaan; een bestand kan net verdwijnen.
      else if (!name.endsWith('.crswap')) { try { out[pre + name] = (await h.getFile()).size; } catch {} }
    }
  };
  await walk(rootDir, '');
  return out;
  }
});
const waitFor = async (fn, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await desk.waitForTimeout(300); } return false; };
const shoot = async () => { await desk.keyboard.press('Space'); };

try {
  await desk.goto(BASE + '#/');
  await desk.click('text=Nieuw boek');
  await desk.fill('input[name=title]', 'Inleiding psychologie');
  await desk.fill('input[name=startPage]', '10');
  check(await desk.locator('#per-shot').isHidden(), 'keuze pagina\'s per foto verborgen bij "Tekst herkennen"');
  await desk.check('input[name=mode][value=foto]');
  check(await desk.locator('#per-shot').isVisible(), 'keuze pagina\'s per foto zichtbaar bij "Alleen foto\'s"');
  await desk.click('button[type=submit]');
  await desk.waitForSelector('.book-h1');
  check(/Alleen foto's · 2 pagina's per foto/.test(await desk.locator('.book-h1 + p').innerText()), 'boekscherm toont fotomodus');
  check(await desk.locator('h2', { hasText: /^Pagina's$/ }).count() === 0, 'geen lijst met tekstpagina\'s bij een fotoboek');
  await desk.screenshot({ path: join(out, 'foto-boek-leeg.png') });

  await desk.click('text=Foto\'s maken met de lamp');
  await desk.waitForSelector('.qr-link', { timeout: 20000 });
  await lamp.goto(await desk.getAttribute('.qr-link', 'href'));
  await lamp.click('#tap');
  await desk.waitForSelector('#link-state.pill-ok', { timeout: 30000 });
  check(true, 'iPhone gekoppeld');
  check(await desk.locator('[data-act=foto-choose]').isVisible(), 'vraagt om een map te kiezen');
  check(await desk.locator('#foto-name').innerText() === 'p0010-0011.jpg', 'eerste foto heet p0010-0011.jpg');
  await desk.waitForSelector('#live-wrap:not([hidden])', { timeout: 20000 });

  // Opname zonder map: wacht veilig in de app.
  await shoot();
  check(await waitFor(async () => /1 foto wacht/.test(await desk.locator('#foto-map').innerText())), 'opname zonder map wacht in de app');
  check(/Opgenomen · p\. 10–11/.test(await desk.locator('#live-badge').innerText().catch(() => '')), 'melding op het live beeld met p. 10–11');
  check(await desk.locator('#foto-name').innerText() === 'p0012-0013.jpg', 'volgende foto is p0012-0013.jpg');
  await desk.screenshot({ path: join(out, 'foto-wacht.png') });

  // Map kiezen: de wachtende foto wordt weggeschreven.
  await desk.click('[data-act=foto-choose]');
  check(await waitFor(async () => (await files())['p0010-0011.jpg'] > 100000), 'na map kiezen staat p0010-0011.jpg in de map (>100 kB)');
  check(await waitFor(async () => /Inleiding psychologie/.test(await desk.locator('.foto-dir').innerText().catch(() => ''))), 'map wordt getoond');

  // Hoofdstuk: eigen submap.
  await desk.click('[data-act=foto-chapter]');
  await desk.fill('.sheet input[name=title]', '3. Geheugen');
  await desk.click('.sheet button:has-text("Toevoegen")');
  await desk.waitForTimeout(400);
  check(await desk.locator('#foto-name').innerText() === '03 Geheugen/p0012-0013.jpg', 'na nieuw hoofdstuk: 03 Geheugen/p0012-0013.jpg');
  await desk.waitForTimeout(4500);   // ander beeld in de nepcamera
  await shoot();
  check(await waitFor(async () => (await files())['03 Geheugen/p0012-0013.jpg'] > 100000), 'foto in de hoofdstukmap opgeslagen');

  // Laatste overdoen: bestand weg, teller terug, opnieuw opnemen.
  await desk.click('[data-act=foto-redo]');
  check(await waitFor(async () => !(await files())['03 Geheugen/p0012-0013.jpg']), 'overdoen verwijdert de laatste foto');
  check(await waitFor(async () => await desk.locator('#foto-name').innerText() === '03 Geheugen/p0012-0013.jpg', 3000), 'teller terug op p. 12–13');
  await shoot();
  check(await waitFor(async () => (await files())['03 Geheugen/p0012-0013.jpg'] > 100000), 'opnieuw opgenomen onder dezelfde naam');

  // Pagina overslaan met +, dan ontbrekende pagina's zichtbaar.
  await desk.click('[data-act=foto-inc]');
  check(await waitFor(async () => await desk.locator('#foto-name').innerText() === '03 Geheugen/p0016-0017.jpg', 3000), '+ springt twee pagina\'s verder');
  await desk.waitForTimeout(4500);
  await shoot();
  check(await waitFor(async () => (await files())['03 Geheugen/p0016-0017.jpg'] > 100000), 'p0016-0017.jpg opgeslagen');
  check(await waitFor(async () => /Ontbreekt: 14–15/.test(await desk.locator('#foto-sum').innerText())), 'ontbrekende pagina\'s 14–15 gemeld');
  await desk.screenshot({ path: join(out, 'foto-lamp.png') });

  // Herladen: map en teller blijven.
  await desk.reload();
  await desk.waitForSelector('#foto-name');
  check(await waitFor(async () => /Inleiding psychologie/.test(await desk.locator('#foto-map').innerText())), 'na herladen is de map er nog');
  check(await desk.locator('#foto-name').innerText() === '03 Geheugen/p0018-0019.jpg', 'na herladen verder bij p. 18–19');

  // Boekscherm: aantal foto's en hoofdstukmap.
  await desk.click('a.back');
  await desk.waitForSelector('.book-h1');
  check(/3\s*foto's in map Inleiding psychologie/.test(await desk.locator('.progress').innerText()), 'boekscherm telt 3 foto\'s in de map');
  check(/map 03 Geheugen/.test(await desk.locator('.list-sub').first().innerText()), 'hoofdstuk toont zijn map');
  await desk.screenshot({ path: join(out, 'foto-boek.png') });
  log('  bestanden:', JSON.stringify(await files()));
} catch (err) {
  log('FOUT ' + err.message.split('\n')[0]);
  failed++;
  await desk.screenshot({ path: join(out, 'foto-fout.png') }).catch(() => {});
}
await browser.close();
server.close();
peer.close?.();
process.exit(failed ? 1 : 0);
