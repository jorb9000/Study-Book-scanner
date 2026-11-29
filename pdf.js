/* Boekscanner — een eenvoudige pdf van JPEG-pagina's, zonder bibliotheek.
   Elke JPEG gaat ongewijzigd in de pdf (DCTDecode), één afbeelding per pagina.
   pages: [{ blob, w, h }], met w en h in pixels. Geeft een Blob (application/pdf). */

const PAGE_H = 842;   // punten: de hoogte van een A4; de breedte volgt uit de pagina zelf

export async function makePdf(pages, title = 'Boek') {
  const enc = new TextEncoder();
  const parts = [];
  const offsets = [];
  let pos = 0;
  const put = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); pos += b.length; };
  const obj = (n, body) => { offsets[n] = pos; put(`${n} 0 obj\n`); body(); put('\nendobj\n'); };

  const n = pages.length;
  const pageIds = pages.map((_, i) => 3 + i * 3);
  const infoId = 3 + n * 3;
  put('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  obj(1, () => put('<< /Type /Catalog /Pages 2 0 R >>'));
  obj(2, () => put(`<< /Type /Pages /Count ${n} /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] >>`));
  for (let i = 0; i < n; i++) {
    const p = pages[i], id = pageIds[i];
    const w = Math.round(PAGE_H * p.w / p.h * 100) / 100, h = PAGE_H;
    const content = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    obj(id, () => put(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`));
    obj(id + 1, () => { put(`<< /Length ${content.length} >>\nstream\n`); put(content); put('\nendstream'); });
    const jpg = new Uint8Array(await p.blob.arrayBuffer());
    obj(id + 2, () => {
      put(`<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`);
      put(jpg);
      put('\nendstream');
    });
  }
  const safe = String(title).replace(/[^\x20-\x7E]/g, '?').replace(/[()\\]/g, '\\$&');
  obj(infoId, () => put(`<< /Title (${safe}) /Producer (Boekscanner) >>`));
  const xref = pos;
  const size = infoId + 1;
  let x = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let i = 1; i < size; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  put(x);
  put(`trailer\n<< /Size ${size} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}
