import { describe, it, expect } from "vitest";
import en from "../../messages/en.json";
import sw from "../../messages/sw.json";
import { PERMANENT_OCR_ERRORS } from "@/lib/ocr/text";

function flattenKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(obj)
    .flatMap(([k, v]) =>
      v && typeof v === "object"
        ? flattenKeys(v as Record<string, unknown>, `${prefix}${k}.`)
        : [`${prefix}${k}`],
    )
    .sort();
}

describe("translations", () => {
  it("sw has exactly the same keys as en", () => {
    expect(flattenKeys(sw)).toEqual(flattenKeys(en));
  });

  it("explains every reason a file can never be read by OCR, in both languages", () => {
    for (const messages of [en, sw]) {
      const keys = flattenKeys(messages as Record<string, unknown>);
      for (const code of PERMANENT_OCR_ERRORS) expect(keys).toContain(`ocr.unreadable.${code}`);
    }
    expect(PERMANENT_OCR_ERRORS).toContain("encrypted_pdf");
  });
});
