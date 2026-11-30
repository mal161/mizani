import { PDFDocument } from "pdf-lib";

/**
 * Long PDFs are read in parts: each part is a new PDF holding a range of the original's pages, sent to the OCR
 * service on its own, so text appears part by part and no single request has to carry (or wait for) the whole file.
 */

/** Pages per part, and the most bytes a part may have (the hosted OCR service accepts about 4 MB per request). */
export const OCR_PART_PAGES = 20;
export const OCR_PART_MAX_BYTES = 3_500_000;

export interface PdfSource {
  doc: PDFDocument;
  pageCount: number;
}

/** Opens a PDF for splitting; null when the PDF library cannot (encrypted, damaged): such files are sent whole. */
export async function openPdfForParts(bytes: Uint8Array): Promise<PdfSource | null> {
  try {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const pageCount = doc.getPageCount();
    return pageCount > 0 ? { doc, pageCount } : null;
  } catch {
    return null;
  }
}

async function cut(src: PdfSource, from: number, to: number): Promise<Uint8Array> {
  const part = await PDFDocument.create();
  const pages = await part.copyPages(src.doc, Array.from({ length: to - from }, (_, i) => from + i));
  for (const p of pages) part.addPage(p);
  return part.save();
}

/**
 * The next part starting at page `from` (0-based): up to `pages` pages, halved until it fits in `maxBytes`, but never
 * fewer than one page (a single page that is still too large is sent, and the service decides).
 */
export async function nextPdfPart(
  src: PdfSource,
  from: number,
  limits: { pages: number; maxBytes: number } = { pages: OCR_PART_PAGES, maxBytes: OCR_PART_MAX_BYTES },
): Promise<{ from: number; to: number; bytes: Uint8Array }> {
  let count = Math.max(1, Math.min(limits.pages, src.pageCount - from));
  for (;;) {
    const bytes = await cut(src, from, from + count);
    if (bytes.length <= limits.maxBytes || count === 1) return { from, to: from + count, bytes };
    count = Math.max(1, Math.floor(count / 2));
  }
}
