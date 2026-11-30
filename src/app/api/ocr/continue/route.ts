import { after } from "next/server";
import { hasCronSecret } from "@/lib/auth/cron-secret";
import { runOcr } from "@/lib/ocr/run";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Internal: carries on reading a long scanned document in a fresh background task, when the previous task ran out
 * of time (lib/ocr/run.ts hands over here). Server-to-server only: Authorization: Bearer $CRON_SECRET.
 * Answers at once (202); the reading happens after the response.
 */
export async function POST(req: Request) {
  if (!hasCronSecret(req.headers.get("authorization"))) {
    return new Response("Unauthorized", { status: 401 });
  }
  let documentId = "";
  try {
    const body = (await req.json()) as { documentId?: unknown };
    documentId = typeof body.documentId === "string" ? body.documentId : "";
  } catch {
    documentId = "";
  }
  if (!UUID.test(documentId)) return new Response("Bad request", { status: 400 });
  after(() => runOcr(documentId).then(() => undefined));
  return new Response(null, { status: 202 });
}
