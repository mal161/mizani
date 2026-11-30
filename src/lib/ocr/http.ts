import { OcrError, type OcrProvider, type OcrResult } from "./provider";
import { isPermanentOcrError, type PermanentOcrError } from "./text";

/** The permanent code recorded for a 413/415/422 whose body has a code the app does not know. */
const PERMANENT_BY_STATUS: Record<number, PermanentOcrError> = {
  413: "file_too_large",
  415: "unsupported_type",
  422: "unreadable",
};

/** A soma-OCR instance, through its public v1 API only. */
export class HttpOcrProvider implements OcrProvider {
  readonly name = "http";
  constructor(
    private readonly url: string,
    private readonly apiKey: string,
  ) {}

  async read(bytes: Uint8Array, fileName: string, mime: string): Promise<OcrResult> {
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart], { type: mime }), fileName);
    form.append("languages", "eng+swa");
    let res: Response;
    try {
      res = await fetch(`${this.url.replace(/\/+$/, "")}/v1/ocr`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}` },
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new OcrError("unreachable", true);
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      const code = body?.error ?? `http_${res.status}`;
      // 400/401/403/404: our key, URL or languages are wrong; fixing the setting must make these documents readable.
      if ([400, 401, 403, 404].includes(res.status)) throw new OcrError(code, true, false);
      // 413/415/422: this file can never be read, recorded with a code the app knows is permanent.
      const permanent = PERMANENT_BY_STATUS[res.status];
      if (permanent) throw new OcrError(isPermanentOcrError(code) ? code : permanent, false);
      // 429/5xx: try again later.
      throw new OcrError(code, res.status === 429 || res.status >= 500);
    }
    const b = (await res.json()) as { text: string; confidence: number; page_count: number; engine: string };
    return { text: b.text, confidence: b.confidence, pageCount: b.page_count, engine: b.engine };
  }
}
