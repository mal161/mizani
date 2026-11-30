import { sweepDeadlines } from "@/lib/cases/deadlines";
import { sweepOcr } from "@/lib/ocr/run";
import { hasCronSecret } from "@/lib/auth/cron-secret";
import { purgeTestSms } from "@/lib/sms/test-inbox";

/** Daily sweep: deadlines, OCR retries and backfill, then the test SMS inbox purge (Vercel Cron sends Authorization: Bearer $CRON_SECRET). */
export async function GET(req: Request) {
  const startedAt = Date.now();
  if (!hasCronSecret(req.headers.get("authorization"))) {
    return new Response("Unauthorized", { status: 401 });
  }
  const result = await sweepDeadlines(new Date());
  // The OCR time budget counts from here: the deadline sweep above uses part of the function limit.
  const ocr = await sweepOcr({ startedAt });
  const testSmsPurged = await purgeTestSms(new Date());
  return Response.json({ ...result, ocr, testSmsPurged });
}
