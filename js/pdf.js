/* Minimal PDF writer: one JPEG per page. Sizes are in points (1/72 inch). */
const PdfWriter = (() => {
  const SIZES = { a4: [595.28, 841.89], letter: [612, 792], legal: [612, 1008], a5: [419.53, 595.28] };

  /* size: a key of SIZES, or 'fit' to shape the page like the scan. */
  function layout(imgW, imgH, size, margin) {
    const landscape = imgW > imgH;
    let pageW, pageH;
    if (size === 'fit') {
      const scale = SIZES.a4[1] / Math.max(imgW, imgH);
      pageW = imgW * scale + margin * 2;
      pageH = imgH * scale + margin * 2;
    } else {
      [pageW, pageH] = landscape ? [SIZES[size][1], SIZES[size][0]] : SIZES[size];
    }
    const scale = Math.min((pageW - margin * 2) / imgW, (pageH - margin * 2) / imgH);
    const w = imgW * scale, h = imgH * scale;
    return { pageW, pageH, x: (pageW - w) / 2, y: (pageH - h) / 2, w, h };
  }

  // UTF-16 hex string, so titles in Bangla or any other script work.
  function textString(s) {
    let hex = 'FEFF';
    for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, '0');
    return `<${hex}>`;
  }

  /* pages: [{ jpeg: Uint8Array, width, height }] -> Blob */
  function build(pages, { size = 'a4', margin = 0, title = 'Scan' } = {}) {
    const encoder = new TextEncoder();
    const chunks = [];
    const offsets = [];
    let length = 0;
    const write = (data) => {
      const bytes = typeof data === 'string' ? encoder.encode(data) : data;
      chunks.push(bytes);
      length += bytes.length;
    };
    const object = (id, body) => {
      offsets[id] = length;
      write(`${id} 0 obj\n`);
      body();
      write('\nendobj\n');
    };
    const num = (n) => n.toFixed(2);

    write('%PDF-1.4\n');
    write(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    const pageId = (i) => 4 + i * 3;
    object(1, () => write('<< /Type /Catalog /Pages 2 0 R >>'));
    object(2, () => write(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] >>`));
    object(3, () => write(`<< /Title ${textString(title)} /Producer (DocScanner) >>`));

    pages.forEach((page, i) => {
      const id = pageId(i);
      const box = layout(page.width, page.height, size, margin);
      const content = `q ${num(box.w)} 0 0 ${num(box.h)} ${num(box.x)} ${num(box.y)} cm /Im0 Do Q`;
      object(id, () => write(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(box.pageW)} ${num(box.pageH)}] /Resources << /XObject << /Im0 ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`));
      object(id + 1, () => write(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
      object(id + 2, () => {
        write(`<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`);
        write(page.jpeg);
        write('\nendstream');
      });
    });

    const count = offsets.length;
    const xref = length;
    write(`xref\n0 ${count}\n0000000000 65535 f \n`);
    for (let i = 1; i < count; i++) write(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
    write(`trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(chunks, { type: 'application/pdf' });
  }

  return { build, layout };
})();
