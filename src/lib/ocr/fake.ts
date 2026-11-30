import { PDFDocument } from "pdf-lib";
import { OcrError, type OcrProvider, type OcrResult } from "./provider";

/**
 * Deterministic stand-in for tests and demos without an OCR service. Never calls a network. For a PDF it reports the
 * part's real page count ("Scanned text of <file>: N pages"), so reading in parts can be checked.
 */
export class FakeOcrProvider implements OcrProvider {
  readonly name = "fake";
  calls: { fileName: string; mime: string; pages: number }[] = [];
  private nextError: OcrError | null = null;

  failNext(error: OcrError) {
    this.nextError = error;
  }

  async read(bytes: Uint8Array, fileName: string, mime: string): Promise<OcrResult> {
    const pages = mime === "application/pdf" ? await PDFDocument.load(bytes).then((d) => d.getPageCount(), () => 1) : 1;
    this.calls.push({ fileName, mime, pages });
    const err = this.nextError;
    this.nextError = null;
    if (err) throw err;
    if (fileName.includes("ocr-fail")) throw new OcrError("engine_error", true);
    const confidence = fileName.includes("low-confidence") ? 40 : 90;
    const text = mime === "application/pdf" ? `Scanned text of ${fileName}: ${pages} page${pages === 1 ? "" : "s"}` : `Scanned text of ${fileName}`;
    return { text, confidence, pageCount: pages, engine: "fake" };
  }
}
