import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { uploadEvidence } from "@/lib/cases/evidence";
import { resetOcrProviderForTests } from "@/lib/ocr";
import { rereadDocumentTextAs, runOcr } from "@/lib/ocr/run";
import { ForbiddenError, type StaffUser } from "@/lib/auth/staff-types";
import { adminClient, signInAs, signInStaff, makeCase } from "../helpers/db";

let officer: StaffUser;
let commissioner: StaffUser;
let caseId: string;
let complainantId: string;
const row = async (id: string) => (await adminClient().from("document_texts").select("*").eq("document_id", id).single()).data;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

/** A fresh uploaded document with the given OCR row. */
async function doc(name: string, fields: Record<string, unknown>) {
  const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], name, { type: "image/png" });
  const [id] = await uploadEvidence(caseId, [png], complainantId);
  await adminClient().from("document_texts").insert({ document_id: id, ...fields });
  return id;
}
const auditCount = async (id: string) =>
  (await adminClient().from("audit_log").select("id").eq("action", "ocr_reread").eq("entity_id", id)).data?.length ?? 0;

async function setOcrEnabled(value: boolean | undefined) {
  if (value === undefined) await adminClient().from("settings").delete().eq("key", "ocr_enabled");
  else await adminClient().from("settings").upsert({ key: "ocr_enabled", value });
}
let savedSetting: boolean | undefined;

beforeAll(async () => {
  const stamp = Date.now();
  const s = await signInStaff("staff", `ocr-reread-staff-${stamp}@test.mizani.local`);
  officer = { id: s.userId, role: "staff", phone: null };
  const c = await signInStaff("commissioner", `ocr-reread-comm-${stamp}@test.mizani.local`);
  commissioner = { id: c.userId, role: "commissioner", phone: null };
  ({ userId: complainantId } = await signInAs("complainant", "+254700008301"));
  caseId = (await makeCase(complainantId)).id;
  const { data } = await adminClient().from("settings").select("value").eq("key", "ocr_enabled").maybeSingle();
  savedSetting = typeof data?.value === "boolean" ? data.value : undefined;
  await setOcrEnabled(true);
});
beforeEach(() => {
  process.env.OCR_PROVIDER = "fake";
  resetOcrProviderForTests();
});
afterAll(async () => {
  await setOcrEnabled(savedSetting);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("rereadDocumentTextAs", () => {
  it("is not allowed for commissioners", async () => {
    const id = await doc("faded-c.png", { status: "failed", error: "engine_error", attempts: 3 });
    await expect(rereadDocumentTextAs(commissioner, id, () => {})).rejects.toBeInstanceOf(ForbiddenError);
    expect(await row(id)).toMatchObject({ status: "failed", attempts: 3 });
  });

  it("gives an officer's document fresh attempts and reads it again", async () => {
    const id = await doc("faded.png", { status: "failed", error: "engine_error", attempts: 3 });
    const tasks: (() => Promise<void>)[] = [];
    expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("started");
    expect(await row(id)).toMatchObject({ status: "pending", attempts: 0, error: null });
    expect(tasks).toHaveLength(1);
    await tasks[0]();
    expect(await row(id)).toMatchObject({ status: "done", text: "Scanned text of faded.png", attempts: 1 });
    const { data: audit } = await adminClient().from("audit_log").select("actor_id").eq("action", "ocr_reread").eq("entity_id", id);
    expect(audit).toEqual([{ actor_id: officer.id }]);
  });

  it("starts one read when 'Read text again' is pressed twice at once", async () => {
    const id = await doc("double-click.png", { status: "failed", error: "engine_error", attempts: 3 });
    const tasks: (() => Promise<void>)[] = [];
    const results = await Promise.all([
      rereadDocumentTextAs(officer, id, (t) => tasks.push(t)),
      rereadDocumentTextAs(officer, id, (t) => tasks.push(t)),
    ]);
    expect(results.sort()).toEqual(["in_progress", "started"]);
    expect(tasks).toHaveLength(1);
    expect(await auditCount(id)).toBe(1);
  });

  it("does not start a second read while one is running (a stale page still showing the failure)", async () => {
    const id = await doc("running.png", { status: "failed", error: "engine_error", attempts: 1 });
    const tasks: (() => Promise<void>)[] = [];
    // The first press starts a read, which claims the document.
    expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("started");
    await adminClient().rpc("claim_document_text", { p_document_id: id, p_max_attempts: 3 });
    const claimed = await row(id);
    expect(claimed?.claimed_at).not.toBeNull();
    // A second press from a page rendered before the first one.
    expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("in_progress");
    expect(tasks).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: "pending", claimed_at: claimed?.claimed_at, attempts: claimed?.attempts });
    expect(await auditCount(id)).toBe(1);
  });

  it("refuses files that can never be read", async () => {
    for (const error of ["unsupported_type", "file_too_large"]) {
      const id = await doc(`never-${error}.png`, { status: "failed", error, attempts: 3 });
      const tasks: (() => Promise<void>)[] = [];
      expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("unreadable");
      expect(tasks).toHaveLength(0);
      expect(await row(id)).toMatchObject({ status: "failed", error, attempts: 3 });
      expect(await auditCount(id)).toBe(0);
    }
  });

  it("retries a read that was interrupted", async () => {
    const id = await doc("interrupted.png", { status: "failed", error: "interrupted", attempts: 3 });
    const tasks: (() => Promise<void>)[] = [];
    expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("started");
    await tasks[0]();
    expect(await row(id)).toMatchObject({ status: "done", claimed_at: null });
  });

  it("retries a read that died part-way and still holds a stale claim", async () => {
    const id = await doc("stalled.png", { status: "pending", attempts: 1, claimed_at: minutesAgo(10) });
    const tasks: (() => Promise<void>)[] = [];
    expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("started");
    expect(await row(id)).toMatchObject({ status: "pending", attempts: 0, claimed_at: null });
    await tasks[0]();
    expect(await row(id)).toMatchObject({ status: "done", claimed_at: null });
  });

  it("retries a pending read that nobody picked up within the stale limit", async () => {
    // Inserted rows keep the given updated_at (the touch trigger runs on UPDATE only).
    const id = await doc("never-picked-up.png", { status: "pending", attempts: 0, claimed_at: null, updated_at: minutesAgo(10) });
    const tasks: (() => Promise<void>)[] = [];
    expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("started");
    await tasks[0]();
    expect(await row(id)).toMatchObject({ status: "done", claimed_at: null });
  });

  it("judges a claim stale by the database clock, not the app server clock", async () => {
    const id = await doc("clock-skew.png", { status: "failed", error: "engine_error", attempts: 1 });
    await adminClient().rpc("claim_document_text", { p_document_id: id, p_max_attempts: 3 });
    // The app server clock runs 10 minutes ahead of the database: the fresh claim must still count as running.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const tasks: (() => Promise<void>)[] = [];
    expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("in_progress");
    expect(tasks).toHaveLength(0);
  });

  it("does nothing while OCR is switched off (the read could not run)", async () => {
    const id = await doc("off.png", { status: "failed", error: "engine_error", attempts: 3 });
    const tasks: (() => Promise<void>)[] = [];
    await setOcrEnabled(false);
    try {
      expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("off");
    } finally {
      await setOcrEnabled(true);
    }
    process.env.OCR_PROVIDER = "none";
    resetOcrProviderForTests();
    expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("off");
    expect(tasks).toHaveLength(0);
    expect(await row(id)).toMatchObject({ status: "failed", error: "engine_error", attempts: 3 });
    expect(await auditCount(id)).toBe(0);
  });

  it("leaves a document that was read alone", async () => {
    const id = await doc("read.png", { status: "failed", error: "engine_error", attempts: 1 });
    expect(await runOcr(id)).toBe("done");
    const tasks: (() => Promise<void>)[] = [];
    expect(await rereadDocumentTextAs(officer, id, (t) => tasks.push(t))).toBe("nothing_to_do");
    expect(tasks).toHaveLength(0);
    expect((await row(id))?.status).toBe("done");
  });
});
