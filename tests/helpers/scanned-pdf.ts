import { PDFDocument, rgb } from "pdf-lib";

/**
 * A scanned-looking PDF: `pages` pages with shapes but no text layer, so Mizani sends it to OCR. `heavy` adds
 * random-looking bytes to every page (an incompressible stream), to make parts large in bytes.
 */
export async function makeScannedPdf(pages: number, heavyBytesPerPage = 0): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([595, 842]);
    page.drawRectangle({ x: 60, y: 700 - (i % 10) * 20, width: 400, height: 12, color: rgb(0.1, 0.1, 0.1) });
    if (heavyBytesPerPage > 0) {
      const noise = new Uint8Array(heavyBytesPerPage);
      let x = (i + 1) * 2654435761;
      for (let j = 0; j < noise.length; j++) {
        x = (x * 1103515245 + 12345) >>> 0;
        noise[j] = x >>> 24;
      }
      const ref = doc.context.register(doc.context.stream(noise, {}));
      page.node.set(doc.context.obj("SomaNoise"), ref);
    }
  }
  return doc.save({ useObjectStreams: false });
}
