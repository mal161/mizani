import { describe, it, expect, beforeEach, vi } from "vitest";
import { isPermanentOcrError, PERMANENT_OCR_ERRORS } from "@/lib/ocr/text";

// runOcr against a stand-in database, to make the steps after a successful claim fail on purpose.
const db = vi.hoisted(() => ({
  updates: [] as Record<string, unknown>[],
  rpcs: [] as { fn: string; args: Record<string, unknown> }[],
  documentLookup: { data: null as unknown, error: null as unknown },
  download: async (): Promise<{ data: unknown; error: unknown }> => ({ data: null, error: { message: "not found" } }),
}));

vi.mock("@/lib/cases/load-workflow", () => ({ loadWorkflowConfig: async () => ({ ocrEnabled: true }) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      db.rpcs.push({ fn, args });
      return { data: true, error: null };
    },
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => (table === "documents" ? db.documentLookup : { data: null, error: null }),
          single: async () => ({ data: { attempts: 1 }, error: null }),
        }),
      }),
      update: (fields: Record<string, unknown>) => ({
        eq: async () => {
          db.updates.push(fields);
          return { error: null };
        },
      }),
    }),
    storage: { from: () => ({ download: () => db.download() }) },
  }),
}));

const { runOcr, rereadOcr, MAX_OCR_ATTEMPTS } = await import("@/lib/ocr/run");

beforeEach(() => {
  process.env.OCR_PROVIDER = "fake";
  db.updates.length = 0;
  db.rpcs.length = 0;
  db.documentLookup = { data: { storage_path: "c/x.png", file_name: "x.png", mime: "image/png" }, error: null };
  db.download = async () => ({ data: null, error: { message: "not found" } });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("runOcr after it has claimed a document", () => {
  it("does not mark the file as never readable when the document lookup itself fails", async () => {
    db.documentLookup = { data: null, error: { message: "connection reset" } };
    expect(await runOcr("doc-1")).toBe("failed");
    const last = db.updates.at(-1)!;
    expect(last).toMatchObject({ status: "failed", claimed_at: null });
    expect(isPermanentOcrError(last.error as string)).toBe(false);
    expect(last.attempts).not.toBe(MAX_OCR_ATTEMPTS);
  });

  it("releases its claim when something unexpected throws, so the page does not say 'Reading…'", async () => {
    db.download = async () => {
      throw new Error("socket hang up");
    };
    expect(await runOcr("doc-2")).toBe("failed");
    expect(db.updates.at(-1)).toMatchObject({ status: "failed", claimed_at: null });
    expect(isPermanentOcrError(db.updates.at(-1)!.error as string)).toBe(false);
  });

  it("still records a document that no longer exists as never readable", async () => {
    db.documentLookup = { data: null, error: null };
    expect(await runOcr("doc-3")).toBe("failed");
    expect(db.updates.at(-1)).toMatchObject({ status: "failed", error: "missing_document", attempts: MAX_OCR_ATTEMPTS, claimed_at: null });
  });
});

describe("rereadOcr", () => {
  it("leaves the stale-claim decision to the database clock (one SQL function, no app-side cutoff)", async () => {
    expect(await rereadOcr("doc-4")).toBe("started");
    expect(db.rpcs).toEqual([{ fn: "reread_document_text", args: { p_document_id: "doc-4", p_permanent: [...PERMANENT_OCR_ERRORS] } }]);
    expect(db.updates).toEqual([]);
  });
});
