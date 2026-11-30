import { describe, it, expect } from "vitest";
import { PDFDocument } from "pdf-lib";
import { openPdfForParts, nextPdfPart } from "@/lib/ocr/parts";
import { makeScannedPdf } from "../helpers/scanned-pdf";

const pagesIn = async (bytes: Uint8Array) => (await PDFDocument.load(bytes)).getPageCount();

describe("splitting a PDF into parts for OCR", () => {
  it("counts the pages and cuts parts of at most 20 pages, starting where reading left off", async () => {
    const src = await openPdfForParts(await makeScannedPdf(45));
    expect(src?.pageCount).toBe(45);
    const first = await nextPdfPart(src!, 0, { pages: 20, maxBytes: 10_000_000 });
    expect([first.from, first.to]).toEqual([0, 20]);
    expect(await pagesIn(first.bytes)).toBe(20);
    const last = await nextPdfPart(src!, 40, { pages: 20, maxBytes: 10_000_000 });
    expect([last.from, last.to]).toEqual([40, 45]);
    expect(await pagesIn(last.bytes)).toBe(5);
  });

  it("makes a part smaller when it would be too large to send, down to a single page", async () => {
    const src = await openPdfForParts(await makeScannedPdf(8, 300_000)); // ~300 KB per page
    const part = await nextPdfPart(src!, 0, { pages: 20, maxBytes: 1_000_000 });
    expect(part.to - part.from).toBeGreaterThanOrEqual(1);
    expect(part.to - part.from).toBeLessThan(8);
    expect(part.bytes.length).toBeLessThanOrEqual(1_000_000);
    const single = await nextPdfPart(src!, 0, { pages: 20, maxBytes: 10 });
    expect(single.to - single.from).toBe(1); // never smaller than one page, even if that page is still too large
  });

  it("returns null for files the PDF library cannot open, so they are sent whole", async () => {
    expect(await openPdfForParts(new TextEncoder().encode("not a pdf at all"))).toBeNull();
  });
});
