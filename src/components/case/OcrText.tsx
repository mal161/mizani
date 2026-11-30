import { getTranslations } from "next-intl/server";
import { OCR_RELIABLE_CONFIDENCE, ocrView, type OcrTextRow } from "@/lib/ocr/text";
import { OcrRereadButton } from "./OcrRereadButton";

export type { OcrTextRow } from "@/lib/ocr/text";

/** The document_texts columns OcrText needs (select them as `document_texts(...)`). */
export const OCR_TEXT_COLUMNS = "status,text,confidence,error,claimed_at,updated_at";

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
  const line = "mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600";

  if (view.kind === "reading") return <p className="mt-1 text-xs text-slate-500">{t("pending")}</p>;
  if (view.kind === "off") return <p className={line}>{t(view.failed ? "offFailed" : "off")}</p>;
  if (view.kind === "unreadable") return <p className={line}>{t(`unreadable.${view.reason}`)}</p>;

  if (view.kind === "failed" || view.kind === "stalled") {
    return (
      <div className={line}>
        <span>{t(view.kind === "failed" ? "failed" : "stalled")}</span>
        {view.reread && rereadAction && (
          <form action={rereadAction}>
            <input type="hidden" name="documentId" value={documentId} />
            <input type="hidden" name="path" value={path} />
            <OcrRereadButton label={t("reread")} pendingLabel={t("rereading")} />
          </form>
        )}
      </div>
    );
  }

  const confidence = Math.round(Number(row.confidence ?? 0));
  const text = (row.text ?? "").trim();
  return (
    <details className="mt-1 rounded-md border border-slate-200 bg-white">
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
