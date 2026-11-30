"use client";

import { useEffect } from "react";
import { useRouter } from "@/i18n/routing";

/**
 * While a scan on this page is still being read (`active`), refreshes the page every few seconds so pages appear as
 * each part finishes. Stops by itself once nothing is reading, and pauses while the tab is in the background.
 */
export function RefreshWhileReading({ active, everyMs = 8000 }: { active: boolean; everyMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, everyMs);
    return () => window.clearInterval(timer);
  }, [active, everyMs, router]);
  return null;
}
