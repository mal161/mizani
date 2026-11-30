import { test, expect } from "@playwright/test";

test("deadline cron endpoint rejects calls without the secret", async ({ request }) => {
  expect((await request.get("/api/cron/deadlines")).status()).toBe(401);
  expect(
    (await request.get("/api/cron/deadlines", { headers: { Authorization: "Bearer wrong" } })).status(),
  ).toBe(401);
});

test("the OCR hand-over route refuses callers without the secret", async ({ request }) => {
  expect((await request.post("/api/ocr/continue", { data: { documentId: "00000000-0000-0000-0000-000000000000" } })).status()).toBe(401);
  expect(
    (await request.post("/api/ocr/continue", { headers: { Authorization: "Bearer wrong" }, data: { documentId: "x" } })).status(),
  ).toBe(401);
});
