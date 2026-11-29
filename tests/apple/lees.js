// Proef: Apple's eigen tekstherkenning (Vision, gratis, zit in macOS) op de testfoto's.
// Draait zonder installatie op een Mac:
//   osascript -l JavaScript tests/apple/lees.js tests/fixtures/*.jpg
// Schrijft apple-uitkomst.json in de huidige map: per foto de gelezen regels met hun plek
// (genormaliseerd 0..1, oorsprong linksonder, in de rechtgedraaide foto), zekerheid en tijd.
// De analyse (pagina's splitsen, leesvolgorde, nauwkeurigheid) gebeurt daarna met
// node tests/apple/meet.mjs apple-uitkomst.json
ObjC.import('Foundation');
ObjC.import('Vision');

function now() { return $.NSDate.date.timeIntervalSince1970; }

function recognize(path, orientation, langs, correction) {
  const req = $.VNRecognizeTextRequest.alloc.init;
  req.recognitionLevel = 0;               // accurate
  req.usesLanguageCorrection = correction;
  if (langs.length) req.recognitionLanguages = $(langs);
  const url = $.NSURL.fileURLWithPath(path);
  const handler = $.VNImageRequestHandler.alloc.initWithURLOrientationOptions(url, orientation, $({}));
  const err = Ref();
  const t0 = now();
  const ok = handler.performRequestsError($([req]), err);
  const ms = Math.round((now() - t0) * 1000);
  if (!ok) throw new Error('Vision faalde: ' + (err[0] ? ObjC.unwrap(err[0].localizedDescription) : '?'));
  const res = req.results;
  const lines = [];
  let score = 0;
  for (let i = 0; i < res.count; i++) {
    const obs = res.objectAtIndex(i);
    const cands = obs.topCandidates(1);
    if (!cands.count) continue;
    const c = cands.objectAtIndex(0);
    const t = ObjC.unwrap(c.string);
    const conf = c.confidence;
    const b = obs.boundingBox;
    lines.push({ t, c: Math.round(conf * 100) / 100, x: b.origin.x, y: b.origin.y, w: b.size.width, h: b.size.height });
    score += t.length * conf;
  }
  return { ms, lines, score };
}

function run(argv) {
  const out = { macos: ObjC.unwrap($.NSProcessInfo.processInfo.operatingSystemVersionString), fotos: [] };
  try {
    const probe = $.VNRecognizeTextRequest.alloc.init;
    probe.recognitionLevel = 0;
    const err = Ref();
    out.talen = ObjC.deepUnwrap(probe.supportedRecognitionLanguagesAndReturnError(err)) || [];
  } catch (e) { out.talen = []; out.talenFout = String(e); }
  const want = ['nl-NL', 'nl', 'de-DE', 'en-US'];
  const langs = want.filter(l => out.talen.includes(l));
  out.gebruikt = langs;
  for (const path of argv) {
    const naam = path.split('/').pop().replace(/\.jpg$/, '');
    const f = { naam };
    try {
      // Richting: lees in vier standen, de stand met de meeste zekere letters wint.
      let best = null;
      for (const o of [1, 6, 8, 3]) {
        const r = recognize(path, o, langs, true);
        if (!best || r.score > best.score) best = { o, ...r };
      }
      f.stand = best.o;
      f.met = { ms: best.ms, lines: best.lines };
      const z = recognize(path, best.o, langs, false);
      f.zonder = { ms: z.ms, lines: z.lines };
    } catch (e) { f.fout = String(e); }
    out.fotos.push(f);
    console.log(naam + (f.fout ? ' FOUT ' + f.fout : ' klaar (' + (f.met.lines.length) + ' regels, ' + f.met.ms + ' ms)'));
  }
  const pad = ObjC.unwrap($.NSFileManager.defaultManager.currentDirectoryPath) + '/apple-uitkomst.json';
  $(JSON.stringify(out)).writeToFileAtomicallyEncodingError(pad, true, $.NSUTF8StringEncoding, null);
  return 'Klaar. Uitkomst staat in ' + pad;
}
