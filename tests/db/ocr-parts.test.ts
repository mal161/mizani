import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { fileComplaint } from "@/lib/cases/file-complaint";
import { getOcrProvider, resetOcrProviderForTests, OcrError } from "@/lib/ocr";
import type { FakeOcrProvider } from "@/lib/ocr/fake";
import { runOcr } from "@/lib/ocr/run";
import { adminClient, signInAs } from "../helpers/db";
import { makeScannedPdf } from "../helpers/scanned-pdf";

const input = {
  advocateNameGiven: "Test Advocate",
  summary: "Advocate kept my money",
  description: "I paid the advocate and the money was never returned to me after the sale.",
  language: "en" as const,
  consentDataProcessing: true as const,
};

let userId: string;
const fake = () => getOcrProvider() as FakeOcrProvider;
const row = async (id: string) => (await adminClient().from("document_texts").select("*").eq("document_id", id).single()).data!;
let savedSetting: unknown;

async function scannedPdf(pages: number): Promise<string> {
  const file = new File([(await makeScannedPdf(pages)) as BlobPart], `bundle-${pages}.pdf`, { type: "application/pdf" });
  const r = await fileComplaint(input, [file], { complainantId: userId, filedBy: userId, channel: "online", locale: "en" });
  return r.documentIds[0];
}

beforeAll(async () => {
  process.env.SMS_PROVIDER = "fake";
  process.env.OCR_PROVIDER = "fake";
  resetOcrProviderForTests();
  ({ userId } = await signInAs("complainant", "+254700008301"));
  const { data } = await adminClient().from("settings").select("value").eq("key", "ocr_enabled").maybeSingle();
  savedSetting = data?.value;
  await adminClient().from("settings").upsert({ key: "ocr_enabled", value: true });
});
beforeEach(() => {
  process.env.OCR_PROVIDER = "fake";
  resetOcrProviderForTests();
  fake().calls.length = 0;
});
afterAll(async () => {
  if (savedSetting === undefined) await adminClient().from("settings").delete().eq("key", "ocr_enabled");
  else await adminClient().from("settings").upsert({ key: "ocr_enabled", value: savedSetting });
});

describe("reading a long scanned PDF in parts", () => {
  it("reads 45 pages as parts of 20, 20 and 5, keeping every part's text in order", async () => {
    const id = await scannedPdf(45);
    expect(await runOcr(id)).toBe("done");
    expect(fake().calls.map((c) => c.pages)).toEqual([20, 20, 5]);
    const r = await row(id);
    expect(r).toMatchObject({ status: "done", pages_total: 45, pages_done: 45, page_count: 45, error: null });
    expect(r.text).toBe(["Scanned text of bundle-45.pdf: 20 pages", "Scanned text of bundle-45.pdf: 20 pages", "Scanned text of bundle-45.pdf: 5 pages"].join("\n\n"));
  });

  it("saves its progress when its time is up, hands the rest to a fresh run, and that run resumes where it stopped", async () => {
    const id = await scannedPdf(45);
    const handedOver: string[] = [];
    const opts = { budgetMs: 1, continueLater: async (docId: string) => void handedOver.push(docId) };

    expect(await runOcr(id, opts)).toBe("pending"); // at least one part per run, then out of time
    expect(await row(id)).toMatchObject({ status: "pending", pages_total: 45, pages_done: 20, claimed_at: null, attempts: 0 });
    expect(handedOver).toEqual([id]);
    expect((await row(id)).text).toBe("Scanned text of bundle-45.pdf: 20 pages");

    expect(await runOcr(id, opts)).toBe("pending");
    expect((await row(id)).pages_done).toBe(40);
    expect(await runOcr(id, opts)).toBe("done");
    expect(fake().calls.map((c) => c.pages)).toEqual([20, 20, 5]); // no page read twice
    expect(handedOver).toEqual([id, id]); // nothing handed over once done
  });

  it("keeps the text read before a failed part and resumes from that part on the next attempt", async () => {
    const id = await scannedPdf(30);
    const opts = { budgetMs: 1, continueLater: async () => undefined };
    expect(await runOcr(id, opts)).toBe("pending");

    fake().failNext(new OcrError("engine_error", true));
    expect(await runOcr(id, opts)).toBe("failed");
    expect(await row(id)).toMatchObject({ status: "failed", error: "engine_error", pages_done: 20, text: "Scanned text of bundle-30.pdf: 20 pages" });

    expect(await runOcr(id)).toBe("done");
    expect(fake().calls.map((c) => c.pages)).toEqual([20, 10, 10]); // the failed part (pages 21-30) was read again
    expect(await row(id)).toMatchObject({ status: "done", pages_done: 30, page_count: 30 });
  });

  it("does not use up attempts on a long document that keeps making progress", async () => {
    const id = await scannedPdf(65); // 4 parts: more runs than MAX_OCR_ATTEMPTS
    const opts = { budgetMs: 1, continueLater: async () => undefined };
    let status = "pending";
    for (let i = 0; i < 6 && status === "pending"; i++) status = await runOcr(id, opts);
    expect(status).toBe("done");
    expect(await row(id)).toMatchObject({ pages_done: 65 });
  });

  it("reads a short scanned PDF in one part and records its pages", async () => {
    const id = await scannedPdf(3);
    expect(await runOcr(id)).toBe("done");
    expect(await row(id)).toMatchObject({ status: "done", pages_total: 3, pages_done: 3, page_count: 3 });
  });
});
