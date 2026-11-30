"use client";

import { useFormStatus } from "react-dom";

/** "Read text again": disabled, with a short "Starting…", while the request is on its way (one press, one read). */
export function OcrRereadButton({ label, pendingLabel }: { label: string; pendingLabel: string }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      aria-disabled={pending}
      className="font-medium text-primary underline underline-offset-2 hover:text-primary-hover disabled:cursor-wait disabled:text-slate-500 disabled:no-underline"
    >
      {pending ? pendingLabel : label}
    </button>
  );
}
