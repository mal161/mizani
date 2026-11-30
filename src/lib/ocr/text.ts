/** A document's OCR result as staff pages and the AI summary read it. */
export interface OcrTextRow {
  status: "pending" | "done" | "failed" | "skipped";
  text: string | null;
  confidence: number | null;
  /** Short failure code (`failed` only). */
  error?: string | null;
  /** Set while a read holds the document (see claim_document_text). */
  claimed_at?: string | null;
  updated_at?: string | null;
  /** Long PDFs are read in parts: pages in the document, and pages read so far. */
  pages_total?: number | null;
  pages_done?: number | null;
}

/** Pages read of the total, for a multi-page document still being read or stopped part-way; otherwise null. */
export function ocrProgress(row: OcrTextRow | null): { done: number; total: number } | null {
  if (!row || row.status === "done" || row.status === "skipped") return null;
  const total = Number(row.pages_total ?? 0);
  if (total <= 1) return null;
  return { done: Math.min(Number(row.pages_done ?? 0), total), total };
}

/** Below this mean confidence, OCR text is shown with a warning and kept out of AI summaries. */
export const OCR_RELIABLE_CONFIDENCE = 60;

/**
 * A claim older than this belongs to a read that died (the function limit is 5 minutes, and
 * claim_document_text uses the same 5 minutes before it lets another reader take the document).
 */
export const OCR_STALE_CLAIM_MS = 5 * 60_000;

/**
 * Failure codes for files that can never be read: trying again cannot help, so "Read text again" is not
 * offered (and refused by the server). soma-OCR: 415 unsupported_type, 413 file_too_large / image_too_large /
 * too_many_pages, 422 unreadable / encrypted_pdf (needs a password); Mizani: missing_document.
 * HttpOcrProvider records one of these only when soma-OCR's JSON body names it; any other 413/415/422 is
 * recorded as http_<status> (not retried automatically, but staff can still re-read it). If an operator
 * raises soma-OCR's limits, see docs/handover/operations.md.
 */
export const PERMANENT_OCR_ERRORS = [
  "unsupported_type",
  "file_too_large",
  "image_too_large",
  "too_many_pages",
  "unreadable",
  "missing_document",
  "encrypted_pdf",
] as const;
export type PermanentOcrError = (typeof PERMANENT_OCR_ERRORS)[number];

export function isPermanentOcrError(code: string | null | undefined): code is PermanentOcrError {
  return (PERMANENT_OCR_ERRORS as readonly string[]).includes(code ?? "");
}

/** A pending read whose holder died (stale claim), or that nobody picked up within the same time. */
export function isStalledOcr(row: Pick<OcrTextRow, "status" | "claimed_at" | "updated_at">, now: number): boolean {
  if (row.status !== "pending") return false;
  const since = row.claimed_at ?? row.updated_at;
  return since ? now - Date.parse(since) > OCR_STALE_CLAIM_MS : false;
}

export type OcrView =
  | { kind: "hidden" }
  | { kind: "text" }
  | { kind: "reading" }
  | { kind: "stalled"; reread: boolean }
  | { kind: "failed"; reread: boolean }
  | { kind: "unreadable"; reason: PermanentOcrError }
  | { kind: "off"; failed: boolean };

/**
 * What the case page shows for one document's OCR. `ocrOn`: an OCR provider is configured and the admin
 * setting is on. `canReread`: the viewer may press "Read text again" (officers and admins).
 */
export function ocrView(row: OcrTextRow | null, opts: { ocrOn: boolean; canReread: boolean; now: number }): OcrView {
  if (!row || row.status === "skipped") return { kind: "hidden" };
  if (row.status === "done") return { kind: "text" };
  if (row.status === "failed" && isPermanentOcrError(row.error)) return { kind: "unreadable", reason: row.error };
  if (!opts.ocrOn) return { kind: "off", failed: row.status === "failed" };
  if (row.status === "failed") return { kind: "failed", reread: opts.canReread };
  return isStalledOcr(row, opts.now) ? { kind: "stalled", reread: opts.canReread } : { kind: "reading" };
}
