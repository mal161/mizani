import { createAdminClient } from "@/lib/supabase/admin";
import { extractPdfText } from "@/lib/ai/document-text";
import { loadWorkflowConfig } from "@/lib/cases/load-workflow";
import { getOcrProvider, OcrError, type OcrProvider, type OcrResult } from "./index";
import { logAudit } from "@/lib/audit";
import { ForbiddenError, type StaffUser } from "@/lib/auth/staff-types";
import { isPermanentOcrError, PERMANENT_OCR_ERRORS } from "./text";
import { nextPdfPart, openPdfForParts } from "./parts";

/** Reads per document before it stays `failed` (the cron retries until then). */
export const MAX_OCR_ATTEMPTS = 3;
/** Documents read per cron run, one after another. */
export const OCR_SWEEP_BATCH = 5;
/**
 * No new read starts after this much of the cron request (each read may take up to 120 s; the function limit is
 * 300 s). Counted from when the request started (`startedAt`): other work runs before the OCR sweep.
 */
export const OCR_SWEEP_BUDGET_MS = 150_000;

export type OcrRunStatus = "done" | "failed" | "skipped" | "pending" | "off";

/**
 * A long PDF is read part by part (parts.ts). One run starts no new part after this long (each part may take up to
 * 120 s), so a run's claim always ends well inside the 5 minutes after which another reader may take the document.
 * It then saves its progress and hands the rest to a fresh run (continueLater).
 */
export const OCR_RUN_BUDGET_MS = 150_000;

export interface RunOptions {
  /** How long this run may keep starting new parts (default OCR_RUN_BUDGET_MS). At least one part is always read. */
  budgetMs?: number;
  /** Starts a fresh run for the rest of a long document (default: the internal /api/ocr/continue route). */
  continueLater?: (documentId: string) => Promise<void>;
}

/** Asks this deployment's /api/ocr/continue route (CRON_SECRET) to carry on reading in a new background task. */
async function continueViaRoute(documentId: string): Promise<void> {
  const base = process.env.APP_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "");
  const secret = process.env.CRON_SECRET;
  if (!base || !secret) {
    console.warn("ocr: set APP_URL and CRON_SECRET so long documents continue at once; the daily job carries on meanwhile");
    return;
  }
  try {
    await fetch(`${base.replace(/\/+$/, "")}/api/ocr/continue`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ documentId }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    console.warn("ocr: could not hand over a long document; the daily job carries on", e instanceof Error ? e.message : "");
  }
}

async function ocrActive(): Promise<boolean> {
  if (!getOcrProvider()) return false;
  return (await loadWorkflowConfig()).ocrEnabled;
}

/**
 * Reads one uploaded document through the OCR provider and stores the result in document_texts.
 * PDFs that already have a text layer are `skipped`. Never throws: every failure is recorded with a short code.
 * Returns "off" (and writes nothing) when OCR is switched off or not configured.
 */
export async function runOcr(documentId: string, opts: RunOptions = {}): Promise<OcrRunStatus> {
  const started = Date.now();
  try {
    if (!(await ocrActive())) return "off";
    const provider = getOcrProvider()!;
    const admin = createAdminClient();

    const { data: claimed, error: claimErr } = await admin.rpc("claim_document_text", {
      p_document_id: documentId,
      p_max_attempts: MAX_OCR_ATTEMPTS,
    });
    if (claimErr) throw new Error(`claim: ${claimErr.message}`);
    if (!claimed) {
      // Already read, out of attempts, or another reader has it right now.
      const { data } = await admin.from("document_texts").select("status").eq("document_id", documentId).maybeSingle();
      return (data?.status as OcrRunStatus | undefined) ?? "pending";
    }

    try {
      return await readClaimed(admin, provider, documentId, started, opts);
    } catch (e) {
      // We hold the claim: release it with a failure staff can retry, instead of leaving the document "Reading…"
      // until the claim goes stale.
      console.error("ocr read failed", documentId, e instanceof Error ? e.message : "unknown");
      await admin
        .from("document_texts")
        .update({ status: "failed", error: "internal_error", claimed_at: null })
        .eq("document_id", documentId)
        .then(
          () => undefined,
          () => undefined,
        );
      return "failed";
    }
  } catch (e) {
    console.error("ocr run failed", documentId, e instanceof Error ? e.message : "unknown");
    return "failed";
  }
}

/** The read itself, once runOcr holds the claim. Every outcome is stored with the claim released. */
async function readClaimed(
  admin: ReturnType<typeof createAdminClient>,
  provider: OcrProvider,
  documentId: string,
  started: number,
  opts: RunOptions,
): Promise<OcrRunStatus> {
  const finish = async (fields: Record<string, unknown>) => {
    const { error } = await admin.from("document_texts").update({ ...fields, claimed_at: null }).eq("document_id", documentId);
    if (error) throw new Error(`finish: ${error.message}`);
  };

  const { data: doc, error: docErr } = await admin.from("documents").select("storage_path,file_name,mime").eq("id", documentId).maybeSingle();
  // A failed lookup is not a missing document: throw, so runOcr records a failure that can be retried.
  if (docErr) throw new Error(`document lookup: ${docErr.message}`);
  if (!doc) {
    await finish({ status: "failed", error: "missing_document", attempts: MAX_OCR_ATTEMPTS });
    return "failed";
  }
  const { data: blob, error: dlErr } = await admin.storage.from("evidence").download(doc.storage_path);
  if (dlErr || !blob) {
    await finish({ status: "failed", error: "download_failed" });
    return "failed";
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());

  if (doc.mime === "application/pdf" && (await extractPdfText(bytes, 200))) {
    await finish({ status: "skipped", error: null });
    return "skipped";
  }

  // A failed read is recorded with its code; whatever earlier parts read is kept, so the next attempt resumes.
  const failed = async (e: unknown): Promise<OcrRunStatus> => {
    const err = e instanceof OcrError ? e : new OcrError("engine_error", true);
    let attempts: Record<string, number> = {};
    if (!err.retryable) attempts = { attempts: MAX_OCR_ATTEMPTS };
    else if (!err.consumesAttempt) {
      const { data } = await admin.from("document_texts").select("attempts").eq("document_id", documentId).single();
      attempts = { attempts: Math.max(0, Number(data?.attempts ?? 1) - 1) };
    }
    await finish({ status: "failed", error: err.code, ...attempts });
    return "failed";
  };

  const pdf = doc.mime === "application/pdf" ? await openPdfForParts(bytes) : null;
  if (!pdf) {
    // An image, or a PDF the PDF library cannot open (the OCR service gives the reason): one read of the whole file.
    let r: OcrResult;
    try {
      r = await provider.read(bytes, doc.file_name, doc.mime);
    } catch (e) {
      return failed(e);
    }
    await finish({
      status: "done",
      text: r.text,
      confidence: r.confidence,
      page_count: r.pageCount,
      pages_total: r.pageCount,
      pages_done: r.pageCount,
      engine: r.engine,
      error: null,
    });
    return "done";
  }

  // A PDF is read part by part, resuming after the pages an earlier run already read.
  const { data: progress, error: progressErr } = await admin
    .from("document_texts")
    .select("pages_done,text,confidence")
    .eq("document_id", documentId)
    .single();
  if (progressErr) throw new Error(`progress: ${progressErr.message}`);
  let done = Math.min(Number(progress.pages_done ?? 0), pdf.pageCount);
  let text = done > 0 ? (progress.text ?? "") : "";
  let confidence = done > 0 ? Number(progress.confidence ?? 0) : 0;
  const { error: totalErr } = await admin.from("document_texts").update({ pages_total: pdf.pageCount }).eq("document_id", documentId);
  if (totalErr) throw new Error(`pages_total: ${totalErr.message}`);

  const budget = opts.budgetMs ?? OCR_RUN_BUDGET_MS;
  let readOne = false;
  while (done < pdf.pageCount) {
    if (readOne && Date.now() - started >= budget) {
      // Out of time: keep what was read, let the claim go, and hand the rest to a fresh run.
      await finish({ status: "pending", error: null });
      await (opts.continueLater ?? continueViaRoute)(documentId);
      return "pending";
    }
    const part = await nextPdfPart(pdf, done);
    let r: OcrResult;
    try {
      r = await provider.read(part.bytes, doc.file_name, "application/pdf");
    } catch (e) {
      return failed(e);
    }
    readOne = true;
    const pages = part.to - part.from;
    confidence = (confidence * done + r.confidence * pages) / (done + pages);
    if (r.text.trim()) text = text ? `${text}\n\n${r.text}` : r.text;
    done = part.to;
    // A part that was read is progress: attempts start again, so a long document is never failed for its length.
    const { error } = await admin
      .from("document_texts")
      .update({ text, confidence: Math.round(confidence * 10) / 10, pages_done: done, page_count: done, engine: r.engine, attempts: 0 })
      .eq("document_id", documentId);
    if (error) throw new Error(`save part: ${error.message}`);
  }
  await finish({ status: "done", error: null, page_count: done });
  return "done";
}

/** Schedules one OCR read per document, e.g. `queueOcr(ids, (t) => after(t))` after an upload. */
export function queueOcr(documentIds: string[], schedule: (task: () => Promise<void>) => void): void {
  for (const id of documentIds) schedule(() => runOcr(id).then(() => undefined));
}

/**
 * Cron: retries `pending`/`failed` documents with attempts left, and reads documents that have never been read
 * (uploaded before OCR existed), oldest first, up to OCR_SWEEP_BATCH per run. `caseId` limits it to one case.
 * `startedAt`: when the cron request started, so the time budget covers the work done before this sweep.
 */
export async function sweepOcr(
  scope: { caseId?: string; budgetMs?: number; startedAt?: number } = {},
): Promise<{ processed: number }> {
  if (!(await ocrActive())) return { processed: 0 };
  const started = scope.startedAt ?? Date.now();
  const budget = scope.budgetMs ?? OCR_SWEEP_BUDGET_MS;
  const admin = createAdminClient();

  // A read killed mid-way (e.g. the function hit its time limit) on its last attempt would stay "pending" for
  // ever: make it a failure, so staff see "Read text again". Earlier attempts are picked up by the retry below.
  // Staleness is judged by the database clock (the one that stamped claimed_at), inside the SQL function.
  let scopeIds: string[] | null = null;
  if (scope.caseId) {
    const { data: docs } = await admin.from("documents").select("id").eq("case_id", scope.caseId);
    scopeIds = (docs ?? []).map((d) => d.id as string);
  }
  const { error: deadErr } = await admin.rpc("mark_interrupted_document_texts", {
    p_max_attempts: MAX_OCR_ATTEMPTS,
    p_document_ids: scopeIds,
  });
  // The cleanup failing must not stop the retries and first reads below.
  if (deadErr) console.error("ocr sweep: marking interrupted reads failed", deadErr.message);

  let retry = admin
    .from("document_texts")
    .select("document_id, documents!inner(case_id)")
    .in("status", ["pending", "failed"])
    .lt("attempts", MAX_OCR_ATTEMPTS)
    .order("updated_at", { ascending: true })
    .limit(OCR_SWEEP_BATCH);
  if (scope.caseId) retry = retry.eq("documents.case_id", scope.caseId);
  const { data: retries } = await retry;

  let unread = admin
    .from("documents")
    .select("id, document_texts!left(document_id)")
    .is("document_texts", null)
    .order("created_at", { ascending: true })
    .limit(OCR_SWEEP_BATCH);
  if (scope.caseId) unread = unread.eq("case_id", scope.caseId);
  const { data: fresh } = await unread;

  const ids = [...(retries ?? []).map((r) => r.document_id as string), ...(fresh ?? []).map((d) => d.id as string)].slice(0, OCR_SWEEP_BATCH);
  let processed = 0;
  for (const id of ids) {
    if (Date.now() - started >= budget) break;
    // A long document may use only what is left of the sweep's budget, then continues in its own run.
    await runOcr(id, { budgetMs: budget - (Date.now() - started) });
    processed += 1;
  }
  return { processed };
}

/**
 * The outcome of "Read text again". `started`: fresh attempts given and the read scheduled. `in_progress`: a read
 * holds the document, or was just started by someone else. `unreadable`: the file can never be read.
 * `nothing_to_do`: the document was read, or has no OCR row. `off`: OCR is switched off or not configured.
 */
export type RereadResult = "started" | "in_progress" | "unreadable" | "nothing_to_do" | "off";

/**
 * "Read text again": gives the document fresh attempts (SQL function reread_document_text, one conditional
 * UPDATE), only when no read can be running: a failure that may pass, or a pending read whose claim (or,
 * unclaimed, whose last change) is older than 5 minutes by the database clock. Two presses at once, or a press
 * from a page rendered before a read started, find the row pending and fresh, so a second read is never started.
 * The caller schedules runOcr.
 */
export async function rereadOcr(documentId: string): Promise<Exclude<RereadResult, "off">> {
  const admin = createAdminClient();
  const { data: started, error } = await admin.rpc("reread_document_text", {
    p_document_id: documentId,
    p_permanent: [...PERMANENT_OCR_ERRORS],
  });
  if (error) throw new Error(`reread: ${error.message}`);
  if (started) return "started";

  const { data: row } = await admin.from("document_texts").select("status,error").eq("document_id", documentId).maybeSingle();
  if (row?.status === "pending") return "in_progress";
  if (row?.status === "failed" && isPermanentOcrError(row.error as string | null)) return "unreadable";
  return "nothing_to_do";
}

/** An officer or admin presses "Read text again": fresh attempts, audited, and the read is scheduled. */
export async function rereadDocumentTextAs(
  actor: StaffUser,
  documentId: string,
  schedule: (task: () => Promise<void>) => void,
): Promise<RereadResult> {
  if (actor.role !== "staff" && actor.role !== "admin") throw new ForbiddenError();
  // With OCR off, runOcr returns "off" without touching the row: it would stay pending ("Reading…") for ever.
  if (!(await ocrActive())) return "off";
  const r = await rereadOcr(documentId);
  if (r !== "started") return r;
  await logAudit({ actorId: actor.id, channel: "web", action: "ocr_reread", entity: "documents", entityId: documentId });
  schedule(() => runOcr(documentId).then(() => undefined));
  return "started";
}
