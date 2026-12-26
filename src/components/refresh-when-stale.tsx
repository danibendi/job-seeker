"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { wakeAfterSubmit } from "@/lib/router-wake";

// Server renders this page has already shown. Seeing one again means the copy came from the
// in-app page cache (Back or Forward), not from the server.
const shown = new Set<number>();

/**
 * Keeps Home current when it is shown from an older copy: Back restores the in-app page cache,
 * and a posting opened in another tab changes what Home should ask. Refreshes when a cached copy
 * is shown again, and whenever the tab becomes visible again. Neither is a navigation or a form
 * submission, so each refresh starts the wake that lets it land (DEV-140).
 */
export function RefreshWhenStale({ renderedAt }: { renderedAt: number }) {
  const router = useRouter();
  useEffect(() => {
    const refresh = () => { wakeAfterSubmit(); router.refresh(); };
    if (shown.has(renderedAt)) refresh();
    else shown.add(renderedAt);
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [renderedAt, router]);
  return null;
}
