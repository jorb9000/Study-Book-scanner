// Test van paginering.js: volgorde op paginanummers. Gebruik: node tests/run-paginering-test.mjs
import { orderByPageNumbers, describe } from '../paginering.js';
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'OK  ' : 'FOUT'} ${what}`); if (!ok) failed++; };
// Een spread met nummers onder in de buitenhoek (links even, rechts oneven).
const num = (n, side, conf = 95) => [{ n, conf, x: side ? 0.88 : 0.12, where: 'onder', alone: true }];
const spread = (name, l, r, conf) => ({ name, pages: [l ? num(l, 0, conf) : [], r ? num(r, 1, conf) : []] });
const book = () => [
  { name: '0001.jpg', pages: [[]] },                       // omslag
  spread('0002.jpg', null, null),                          // titelpagina
  spread('0003.jpg', 12, 13), spread('0004.jpg', 14, 15), spread('0005.jpg', 16, null),
  spread('0006.jpg', 18, 19), spread('0007.jpg', 20, 21),
];
const names = (ph, r) => r.order.map(i => ph[i].name.slice(0, 4)).join(' ');

let ph = book(), r = orderByPageNumbers(ph);
check(names(ph, r) === '0001 0002 0003 0004 0005 0006 0007' && !r.moved.length && !r.missing.length, `op volgorde: niets verplaatst (${names(ph, r)})`);

ph = book(); ph.splice(2, 0, ph.splice(5, 1)[0]);       // 0006 (p. 18) per ongeluk vóór 0003
r = orderByPageNumbers(ph);
check(names(ph, r) === '0001 0002 0003 0004 0005 0006 0007', `één foto verkeerd: teruggezet (${names(ph, r)})`);
check(r.moved.length === 1 && r.moved[0].name === '0006.jpg', `alleen die foto gemeld: ${describe(r)}`);

ph = book(); ph.splice(3, 1);                              // p. 14–15 vergeten
r = orderByPageNumbers(ph);
check(r.missing.length === 1 && r.missing[0].from === 14 && r.missing[0].to === 15, `gat gevonden: ${describe(r)}`);

ph = book(); ph.splice(4, 0, spread('0004b.jpg', 14, 15));   // twee keer dezelfde opname
r = orderByPageNumbers(ph);
check(r.dups.length === 1, `dubbele opname gevonden: ${describe(r)}`);

// Een verkeerd gelezen nummer zonder bevestiging (alleen links, niet zeker) verplaatst niets.
ph = book(); ph[4] = spread('0005.jpg', 61, null, 70);
r = orderByPageNumbers(ph);
check(names(ph, r) === '0001 0002 0003 0004 0005 0006 0007', `onzeker nummer verplaatst niets (${names(ph, r)})`);

// Links en rechts spreken elkaar tegen: niets doen.
ph = book(); ph[3] = { name: '0004.jpg', pages: [num(14, 0), num(51, 1)] };
r = orderByPageNumbers(ph);
check(names(ph, r) === '0001 0002 0003 0004 0005 0006 0007', `tegenstrijdig paar verplaatst niets (${names(ph, r)})`);

// Nummers in een inhoudsopgave (rechts in de kolom, op een linkerpagina) tellen niet.
ph = book(); ph[1] = { name: '0002.jpg', pages: [[{ n: 201, conf: 96, x: 0.86, where: 'onder', alone: true }], []] };
r = orderByPageNumbers(ph);
check(names(ph, r) === '0001 0002 0003 0004 0005 0006 0007', `inhoudsopgave telt niet mee (${names(ph, r)})`);

// Te weinig nummers: niets doen.
r = orderByPageNumbers([spread('0001.jpg', 5, 6), spread('0002.jpg', 2, 3)]);
check(r.order.join() === '0,1' && !r.moved.length, 'te weinig nummers: volgorde blijft');

console.log(failed ? `\n${failed} fout(en)` : '\nAlles goed');
process.exit(failed ? 1 : 0);
