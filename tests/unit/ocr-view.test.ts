import { describe, it, expect } from "vitest";
import { isPermanentOcrError, ocrView, OCR_STALE_CLAIM_MS, PERMANENT_OCR_ERRORS, type OcrTextRow } from "@/lib/ocr/text";

const NOW = Date.parse("2026-11-30T10:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const row = (r: Partial<OcrTextRow>): OcrTextRow => ({
  status: "pending",
  text: null,
  confidence: null,
  error: null,
  claimed_at: null,
  updated_at: ago(1_000),
  ...r,
});
const on = { ocrOn: true, canReread: true, now: NOW };

describe("isPermanentOcrError", () => {
  it("is true for files that can never be read", () => {
    for (const code of ["unsupported_type", "file_too_large", "image_too_large", "too_many_pages", "unreadable", "missing_document", "encrypted_pdf"]) {
      expect(isPermanentOcrError(code), code).toBe(true);
    }
  });

  it("is false for failures that trying again can fix", () => {
    for (const code of ["engine_error", "interrupted", "unreachable", "unauthorized", "unsupported_language", "http_503", "download_failed", "internal_error", null, undefined]) {
      expect(isPermanentOcrError(code), String(code)).toBe(false);
    }
  });
});

describe("ocrView", () => {
  it("shows nothing before a read or for PDFs that already had text", () => {
    expect(ocrView(null, on)).toEqual({ kind: "hidden" });
    expect(ocrView(row({ status: "skipped" }), on)).toEqual({ kind: "hidden" });
  });

  it("shows the text once read, whatever the OCR switch says", () => {
    expect(ocrView(row({ status: "done", text: "x", confidence: 90 }), on)).toEqual({ kind: "text" });
    expect(ocrView(row({ status: "done", text: "x", confidence: 90 }), { ...on, ocrOn: false })).toEqual({ kind: "text" });
  });

  it("shows a read in progress, without a button, while a read holds the document or is about to start", () => {
    expect(ocrView(row({ claimed_at: ago(30_000) }), on)).toEqual({ kind: "reading" });
    expect(ocrView(row({ claimed_at: null, updated_at: ago(30_000) }), on)).toEqual({ kind: "reading" });
  });

  it("offers a retry for a read that died part-way (claim older than the stale limit)", () => {
    expect(ocrView(row({ claimed_at: ago(OCR_STALE_CLAIM_MS + 1_000) }), on)).toEqual({ kind: "stalled", reread: true });
    expect(ocrView(row({ claimed_at: null, updated_at: ago(OCR_STALE_CLAIM_MS + 1_000) }), on)).toEqual({ kind: "stalled", reread: true });
    expect(ocrView(row({ claimed_at: ago(OCR_STALE_CLAIM_MS + 1_000) }), { ...on, canReread: false })).toEqual({ kind: "stalled", reread: false });
  });

  it("offers a retry for failures that may pass, to people who may re-read", () => {
    for (const error of ["engine_error", "interrupted", "unreachable", "unauthorized"]) {
      expect(ocrView(row({ status: "failed", error }), on), error).toEqual({ kind: "failed", reread: true });
      expect(ocrView(row({ status: "failed", error }), { ...on, canReread: false }), error).toEqual({ kind: "failed", reread: false });
    }
  });

  it("explains, without a retry, why a file can never be read", () => {
    for (const reason of PERMANENT_OCR_ERRORS) {
      expect(ocrView(row({ status: "failed", error: reason }), on), reason).toEqual({ kind: "unreadable", reason });
    }
  });

  it("explains that a password-protected PDF cannot be read, without a retry", () => {
    expect(ocrView(row({ status: "failed", error: "encrypted_pdf" }), on)).toEqual({ kind: "unreadable", reason: "encrypted_pdf" });
    expect(ocrView(row({ status: "failed", error: "encrypted_pdf" }), { ...on, ocrOn: false })).toEqual({ kind: "unreadable", reason: "encrypted_pdf" });
  });

  it("says OCR is switched off instead of 'Reading…' or offering a retry that cannot run", () => {
    const off = { ...on, ocrOn: false };
    expect(ocrView(row({ claimed_at: ago(30_000) }), off)).toEqual({ kind: "off", failed: false });
    expect(ocrView(row({ claimed_at: ago(OCR_STALE_CLAIM_MS + 1_000) }), off)).toEqual({ kind: "off", failed: false });
    expect(ocrView(row({ status: "failed", error: "engine_error" }), off)).toEqual({ kind: "off", failed: true });
    expect(ocrView(row({ status: "failed", error: "unsupported_type" }), off)).toEqual({ kind: "unreadable", reason: "unsupported_type" });
  });
});

describe("ocrProgress", () => {
  it("reports pages read of the total while a multi-page document is being read, or after it stopped part-way", async () => {
    const { ocrProgress } = await import("@/lib/ocr/text");
    expect(ocrProgress(row({ status: "pending", pages_total: 85, pages_done: 40 }))).toEqual({ done: 40, total: 85 });
    expect(ocrProgress(row({ status: "pending", pages_total: 85, pages_done: 0 }))).toEqual({ done: 0, total: 85 });
    expect(ocrProgress(row({ status: "failed", error: "engine_error", pages_total: 85, pages_done: 40 }))).toEqual({ done: 40, total: 85 });
  });
  it("is null once done, for single pages, and before the page count is known", async () => {
    const { ocrProgress } = await import("@/lib/ocr/text");
    expect(ocrProgress(row({ status: "done", pages_total: 85, pages_done: 85 }))).toBeNull();
    expect(ocrProgress(row({ status: "pending", pages_total: 1, pages_done: 0 }))).toBeNull();
    expect(ocrProgress(row({ status: "pending" }))).toBeNull();
    expect(ocrProgress(null)).toBeNull();
  });
});
