import { OcrError, type OcrProvider, type OcrResult } from "./provider";
import { isPermanentOcrError } from "./text";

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
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      const named = typeof body?.error === "string" ? body.error : null;
      const byStatus = `http_${res.status}`;
      // A failure that is retried never carries a "can never be read" code.
      const retriedCode = named && !isPermanentOcrError(named) ? named : byStatus;
      // 400/401/403/404: our key, URL or languages are wrong; fixing the setting must make these documents readable.
      if ([400, 401, 403, 404].includes(res.status)) throw new OcrError(retriedCode, true, false);
      // 429/5xx: try again later.
      if (res.status === 429 || res.status >= 500) throw new OcrError(retriedCode, true);
      // Other 4xx (413/415/422): not retried automatically. Recorded as never readable only when soma-OCR's JSON names
      // a known permanent reason; anything else (a proxy's HTML 413, a 422 without our error key) is recorded by
      // status, so staff can still press "Read text again".
      throw new OcrError(isPermanentOcrError(named) ? named : byStatus, false);
    }
    const b = (await res.json()) as { text: string; confidence: number; page_count: number; engine: string };
    return { text: b.text, confidence: b.confidence, pageCount: b.page_count, engine: b.engine };
  }
}
