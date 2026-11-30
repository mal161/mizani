import { getTranslations } from "next-intl/server";
import { OCR_RELIABLE_CONFIDENCE, ocrProgress, ocrView, type OcrTextRow } from "@/lib/ocr/text";
import { OcrRereadButton } from "./OcrRereadButton";

export type { OcrTextRow } from "@/lib/ocr/text";

/** The document_texts columns OcrText needs (select them as `document_texts(...)`). */
export const OCR_TEXT_COLUMNS = "status,text,confidence,error,claimed_at,updated_at,pages_total,pages_done";

/**
 * What OCR read from one scanned document, for staff and commissioners only (the RLS on document_texts
 * returns nothing to anyone else). `ocrOn`: OCR is configured and switched on. `rereadAction` adds a
 * "Read text again" button where a read can help (a failure that may pass, or a read that died part-way).
 */
export async function OcrText({
  row,
  documentId,
  path,
  ocrOn,
  rereadAction,
}: {
  row: OcrTextRow | null;
  documentId: string;
  path: string;
  ocrOn: boolean;
  rereadAction?: (formData: FormData) => Promise<void>;
}) {
  // Server component, rendered per request: the clock decides whether a claim is stale.
  const view = ocrView(row, { ocrOn, canReread: Boolean(rereadAction), now: Date.now() });
  if (view.kind === "hidden" || !row) return null;
  const t = await getTranslations("ocr");
  // A long PDF is read in parts: say how far it has got, and show the pages read so far.
  const progress = ocrProgress(row);
  const message =
    view.kind === "reading"
      ? progress
        ? t("progress", progress)
        : t("pending")
      : progress && progress.done > 0 && (view.kind === "failed" || view.kind === "stalled")
        ? t(view.kind === "failed" ? "failedProgress" : "stalledProgress", progress)
      : view.kind === "off"
        ? t(view.failed ? "offFailed" : "off")
        : view.kind === "unreadable"
          ? t(`unreadable.${view.reason}`)
          : view.kind === "failed" || view.kind === "stalled"
            ? t(view.kind)
            : null;
  const canReread = (view.kind === "failed" || view.kind === "stalled") && view.reread && rereadAction;

  // One live region per document, mounted in every state (same element tree), so a change of state is announced.
  return (
    <div className="mt-1">
      <div className={message ? "flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600" : undefined}>
        <p role="status" className={message ? undefined : "sr-only"}>
          {message}
        </p>
        {canReread && (
          <form action={rereadAction}>
            <input type="hidden" name="documentId" value={documentId} />
            <input type="hidden" name="path" value={path} />
            <OcrRereadButton label={t("reread")} pendingLabel={t("rereading")} />
          </form>
        )}
      </div>
      {view.kind === "text" && <OcrTextDetails row={row} t={t} />}
      {view.kind !== "text" && progress && progress.done > 0 && (row.text ?? "").trim() && (
        <details className="mt-1 rounded-md border border-slate-200 bg-white">
          <summary className="cursor-pointer px-3 py-2 text-sm text-slate-700">{t("partial", progress)}</summary>
          <p className="max-h-64 overflow-y-auto px-3 pb-2 text-sm whitespace-pre-wrap text-slate-800">{(row.text ?? "").trim()}</p>
          <p className="px-3 pb-3 text-xs text-slate-500">{t("note")}</p>
        </details>
      )}
    </div>
  );
}

function OcrTextDetails({ row, t }: { row: OcrTextRow; t: Awaited<ReturnType<typeof getTranslations<"ocr">>> }) {
  const confidence = Math.round(Number(row.confidence ?? 0));
  const text = (row.text ?? "").trim();
  return (
    <details className="rounded-md border border-slate-200 bg-white">
      <summary className="cursor-pointer px-3 py-2 text-sm text-slate-700">
        {t("summary", { confidence })}
        {confidence < OCR_RELIABLE_CONFIDENCE && (
          <span className="ml-2 rounded bg-accent-soft px-1.5 py-0.5 text-xs font-medium text-accent-ink">{t("low")}</span>
        )}
      </summary>
      {text ? (
        <p className="max-h-64 overflow-y-auto px-3 pb-2 text-sm whitespace-pre-wrap text-slate-800">{text}</p>
      ) : (
        <p className="px-3 pb-2 text-sm text-slate-600">{t("empty")}</p>
      )}
      <p className="px-3 pb-3 text-xs text-slate-500">{t("note")}</p>
    </details>
  );
}
