import { test, expect, type Page } from "@playwright/test";
import { createClient } from "@supabase/supabase-js";
import { loginAsStaff } from "./helpers";

const db = () => createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

// A tiny valid PNG: the fake OCR provider does not look at the pixels.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

async function waitForOcrText(page: Page, url: string) {
  // OCR runs after the filing response (next/server `after`), so reload until its result is stored.
  await expect(async () => {
    await page.goto(url);
    await expect(page.getByText(/Text read from this scan \(OCR\) · confidence 90%/)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 60_000 });
}

/** Registers a walk-in complaint with one scanned PNG; returns the case slug. */
async function walkInWithScan(page: Page, fileName: string) {
  await page.goto("/en/staff/intake");
  await page.getByLabel("Complainant's full name").fill("Grace Wanjiru");
  await page.getByLabel("Advocate's name").fill("Unlisted Advocate");
  await page.getByLabel("Summary of complaint").fill("Advocate kept the sale money");
  await page.getByLabel("What happened").fill("I sold land through the advocate and the money was never paid to me after the sale.");
  await page.locator('input[name="evidence"]').setInputFiles({ name: fileName, mimeType: "image/png", buffer: PNG });
  await page.getByLabel(/consented/i).check();
  await page.getByRole("button", { name: "Register complaint" }).click();
  return (await page.getByTestId("slip-case-number").textContent())!.trim().replaceAll("/", "-");
}

test("staff and commissioners see text read from a scanned walk-in document; only officers can re-read", async ({ page, browser }) => {
  test.setTimeout(240_000);
  await loginAsStaff(page, "staff", "en", "Nairobi");
  const slug = await walkInWithScan(page, "receipt-scan.png");

  await waitForOcrText(page, `/en/staff/cases/${slug}`);
  await page.getByText(/Text read from this scan/).click();
  await expect(page.getByText("Scanned text of receipt-scan.png")).toBeVisible();
  await expect(page.getByText(/OCR can misread words/)).toBeVisible();

  const commissionerContext = await browser.newContext();
  const commissioner = await commissionerContext.newPage();
  await loginAsStaff(commissioner, "commissioner", "en");
  await commissioner.goto(`/en/commission/cases/${slug}`);
  await expect(commissioner.getByText(/Text read from this scan \(OCR\) · confidence 90%/)).toBeVisible();
  await expect(commissioner.getByRole("button", { name: "Read text again" })).toHaveCount(0);
  await commissionerContext.close();
});

test("the case page tells the truth about each OCR state and only offers a re-read that can run", async ({ page, browser }) => {
  test.setTimeout(300_000);
  await loginAsStaff(page, "staff", "en", "Nairobi");
  const slug = await walkInWithScan(page, "state-scan.png");
  const url = `/en/staff/cases/${slug}`;
  await waitForOcrText(page, url);

  const { data: kase } = await db().from("cases").select("id").eq("case_number", slug.replaceAll("-", "/")).single();
  const { data: doc } = await db().from("documents").select("id").eq("case_id", kase!.id).single();
  const setRow = async (fields: Record<string, unknown>) => {
    const { error } = await db().from("document_texts").update(fields).eq("document_id", doc!.id);
    expect(error).toBeNull();
    await page.goto(url);
  };
  const reread = page.getByRole("button", { name: "Read text again" });
  // Each state is announced from one live region per document.
  const status = (text: string) => page.getByRole("status").filter({ hasText: text });
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

  // A file that can never be read: an explanation, no button.
  await setRow({ status: "failed", error: "unsupported_type", attempts: 3, text: null, claimed_at: null });
  await expect(status("Text cannot be read from this type of file.")).toBeVisible();
  await expect(reread).toHaveCount(0);
  await setRow({ status: "failed", error: "file_too_large", attempts: 3 });
  await expect(status("This file is too large for its text to be read.")).toBeVisible();
  await expect(reread).toHaveCount(0);

  // A read in progress: no button.
  await setRow({ status: "pending", error: null, attempts: 1, claimed_at: minutesAgo(0) });
  await expect(status("Reading the text of this scan…")).toBeVisible();
  await expect(reread).toHaveCount(0);

  // A read that died part-way: offered again.
  await setRow({ status: "pending", attempts: 3, claimed_at: minutesAgo(10) });
  await expect(status("Reading this scan stopped before it finished.")).toBeVisible();
  await expect(reread).toBeVisible();

  // A failure that may pass: offered; pressing it starts one read and the button goes away.
  await setRow({ status: "failed", error: "engine_error", attempts: 3, claimed_at: null });
  await expect(page.getByText("The text of this scan could not be read.")).toBeVisible();
  await reread.click();
  await expect(reread).toHaveCount(0);
  await waitForOcrText(page, url);
  const { data: audits } = await db().from("audit_log").select("id").eq("action", "ocr_reread").eq("entity_id", doc!.id);
  expect(audits).toHaveLength(1);

  // OCR switched off by an admin: no "Reading…" for ever, no button.
  const { data: saved } = await db().from("settings").select("value").eq("key", "ocr_enabled").maybeSingle();
  await db().from("settings").upsert({ key: "ocr_enabled", value: false });
  try {
    await setRow({ status: "pending", error: null, attempts: 0, text: null, claimed_at: null });
    await expect(status("Text reading (OCR) is switched off, so this scan has not been read.")).toBeVisible();
    await expect(page.getByText("Reading the text of this scan…")).toHaveCount(0);
    await setRow({ status: "failed", error: "engine_error", attempts: 3 });
    await expect(status("The text of this scan could not be read, and text reading (OCR) is switched off.")).toBeVisible();
    await expect(reread).toHaveCount(0);

    const commissionerContext = await browser.newContext();
    const commissioner = await commissionerContext.newPage();
    await loginAsStaff(commissioner, "commissioner", "en");
    await commissioner.goto(`/en/commission/cases/${slug}`);
    await expect(commissioner.getByText("The text of this scan could not be read, and text reading (OCR) is switched off.")).toBeVisible();
    await commissionerContext.close();
  } finally {
    if (typeof saved?.value === "boolean") await db().from("settings").upsert({ key: "ocr_enabled", value: saved.value });
    else await db().from("settings").delete().eq("key", "ocr_enabled");
  }
});

test("a long scan read in parts shows its progress and the text so far, and the page updates itself", async ({ page }) => {
  test.setTimeout(300_000);
  await loginAsStaff(page, "staff", "en", "Nairobi");
  const slug = await walkInWithScan(page, "bundle-scan.png");
  const url = `/en/staff/cases/${slug}`;
  await waitForOcrText(page, url);
  const { data: kase } = await db().from("cases").select("id").eq("case_number", slug.replaceAll("-", "/")).single();
  const { data: doc } = await db().from("documents").select("id").eq("case_id", kase!.id).single();
  const set = async (fields: Record<string, unknown>) =>
    expect((await db().from("document_texts").update(fields).eq("document_id", doc!.id)).error).toBeNull();
  const status = (text: string) => page.getByRole("status").filter({ hasText: text });

  // Part-way through: progress, and the pages read so far behind a disclosure.
  await set({ status: "pending", pages_total: 85, pages_done: 40, text: "Pages one to forty of the bundle", claimed_at: new Date().toISOString(), error: null });
  await page.goto(url);
  await expect(status("Reading this scan: 40 of 85 pages…")).toBeVisible();
  await page.getByText("Text read so far (40 of 85 pages)").click();
  await expect(page.getByText("Pages one to forty of the bundle")).toBeVisible();

  // The next part lands while the page is open: it refreshes itself, no reload.
  await set({ pages_done: 60, text: "Pages one to sixty of the bundle", claimed_at: new Date().toISOString() });
  await expect(status("Reading this scan: 60 of 85 pages…")).toBeVisible({ timeout: 20_000 });

  // A part failed: where it stopped, the text so far, and a re-read (which resumes from page 61).
  await set({ status: "failed", error: "engine_error", claimed_at: null, attempts: 1 });
  await page.goto(url);
  await expect(status("could not be read past page 60 of 85")).toBeVisible();
  await expect(page.getByRole("button", { name: "Read text again" })).toBeVisible();
});
