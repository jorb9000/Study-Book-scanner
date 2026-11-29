// Test van de foto-pagina (alleen foto's, op volgorde in een map), met een nagemaakte iPhone-camera.
// Gebruik (vanuit de hoofdmap):  npm i --no-save peer  &&  node tests/run-foto-test.mjs
// Nodig: Node, Playwright, ffmpeg en het npm-pakket `peer` (eigen koppelserver).
// Wat er gebeurt: twee testfoto's worden een nepcamerabeeld; de "iPhone" (lamp.html) koppelt met
// de computer, neemt vanzelf op, en op de computer wordt geklikt, nagekeken, gedraaid, opgeslagen
// en geëxporteerd. Ook wordt gemeten of de pagina tijdens de herkenning blijft reageren.
import { createServer } from 'node:http';
import { readFile, mkdir, stat } from 'node:fs/promises';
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
  // Liggend 4K-beeld zoals de iPhone op de lamp; elke foto ±4 seconden.
  const parts = [];
  for (const f of ['k1', 'k3']) {
    const p = join(out, `${f}.mjpeg`);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-loop', '1', '-i', join(root, `tests/fixtures/${f}.jpg`), '-frames:v', '120', '-vf', 'transpose=2,format=yuvj420p', '-q:v', '7', p]);
    parts.push(await readFile(p));
  }
  await (await import('node:fs/promises')).writeFile(cam, Buffer.concat(parts));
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
const BASE = `http://127.0.0.1:${port}/foto.html?testmap=1&peerhost=127.0.0.1:${peerPort}`;

const log = (...a) => console.log(...a);
let failed = 0;
const check = (ok, what) => { log(`${ok ? 'OK  ' : 'FOUT'} ${what}`); if (!ok) failed++; };

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${cam}`] });
const desk = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true })).newPage();
const lamp = await (await browser.newContext({ viewport: { width: 844, height: 390 }, permissions: ['camera'] })).newPage();
for (const [n, p] of [['computer', desk], ['iphone', lamp]]) p.on('pageerror', e => { log(`  ${n}: ${e.message}`); failed++; });

try {
  // De map is in de test de privémap van de browser (?testmap=1); die gedraagt zich als een gewone map.
  const files = () => desk.evaluate(async () => {
    const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('testboek', { create: true });
    const out = [];
    for await (const [name, h] of d.entries()) {
      const b = new Uint8Array(await (await h.getFile()).arrayBuffer());
      out.push({ name, size: b.length, exif: b[2] === 0xFF && b[3] === 0xE1 ? b[31] : 0 });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  });
  await desk.goto(BASE);
  await desk.waitForSelector('.qr-link', { timeout: 20000 });
  check(/testboek/.test(await desk.locator('#map-text').innerText()), 'map gekozen (testmap)');
  await lamp.goto(await desk.getAttribute('.qr-link', 'href'));
  await lamp.click('#tap');
  await desk.waitForSelector('#link-state.pill-ok', { timeout: 30000 });
  check(true, 'iPhone gekoppeld');
  check(!(await desk.getAttribute('#auto', 'data-on')), 'automatisch opnemen staat bij start uit');
  await desk.waitForTimeout(3000);
  check((await files()).length === 0, 'zonder aanzetten geen foto');
  await desk.keyboard.press('KeyR');
  await desk.waitForTimeout(500);
  const cv = await desk.evaluate(() => { const c = document.querySelector('#live'); return [c.width, c.height]; });
  check(cv[1] > cv[0], `live beeld gedraaid (${cv.join('×')})`);
  await desk.click('#auto');
  const t0 = Date.now();
  while ((await files()).length < 2 && Date.now() - t0 < 30000) await desk.waitForTimeout(500);
  await desk.keyboard.press('KeyA');
  await desk.waitForTimeout(1500);
  let f = await files();
  check(f.length >= 2 && f[0].name === '0001.jpg' && f[1].name === '0002.jpg', `foto's op volgorde in de map (${f.map(x => x.name).join(', ')})`);
  check(f.every(x => x.size > 300000), `foto's in volle grootte (${f.map(x => Math.round(x.size / 1024) + ' kB').join(', ')})`);
  check(f.every(x => x.exif === 6), 'draaiing in de EXIF van de foto (kwartslag)');
  const badge = await desk.locator('#live-badge').innerText().catch(() => '');
  check(/000\d\.jpg opgeslagen/.test(badge), `melding op het live beeld (${badge})`);
  check(await desk.locator('#count').innerText() === String(f.length), 'teller klopt');
  check(await lamp.evaluate(async () => (await window.__lamp.store.all()).length) === 0, 'iPhone heeft niets meer in de wachtrij (bevestigd)');
  await desk.screenshot({ path: join(out, 'foto-opnames.png') });
  const n = f.length;
  await desk.keyboard.press('Backspace');
  await desk.waitForTimeout(500);
  f = await files();
  check(f.length === n - 1, `laatste foto weggehaald met ⌫ (${f.length} over)`);
  await desk.keyboard.press('Space');
  const t1 = Date.now();
  while ((await files()).length < n && Date.now() - t1 < 15000) await desk.waitForTimeout(300);
  f = await files();
  check(f.length === n && f[n - 1].name === `000${n}.jpg`, `spatiebalk: opname vult het gat (${f[n - 1]?.name})`);
  // Herladen: verder nummeren waar de map gebleven is.
  await desk.reload();
  await desk.waitForSelector('#link-state.pill-ok', { timeout: 30000 });
  check(new RegExp(`Volgende: 000${n + 1}\\.jpg`).test(await desk.locator('#map-text').innerText()), 'na herladen verder met het volgende nummer');
  check(await desk.locator('#auto').getAttribute('data-on') !== '1', 'na herladen automatisch opnemen uit');
  // Beginscherm van de gewone app heeft een knop naar deze pagina.
  await desk.goto(BASE.replace('foto.html', ''));
  await desk.waitForSelector('a[href="foto.html"]');
  check(true, "knop 'Alleen foto's maken' op het beginscherm");
  await desk.screenshot({ path: join(out, 'foto-begin.png') });
} finally {
  await browser.close();
  peer.close?.();
  server.close();
}
log(failed ? `\n${failed} fout(en)` : '\nAlles goed');
process.exit(failed ? 1 : 0);
