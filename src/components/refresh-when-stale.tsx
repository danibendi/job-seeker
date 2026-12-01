"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

// Server renders this page has already shown. Seeing one again means the copy came from the
// in-app page cache (Back or Forward), not from the server.
const shown = new Set<number>();

/**
 * Keeps Home current when it is shown from an older copy: Back restores the in-app page cache,
 * and a posting opened in another tab changes what Home should ask. Refreshes when a cached copy
 * is shown again, and whenever the tab becomes visible again.
 */
export function RefreshWhenStale({ renderedAt }: { renderedAt: number }) {
  const router = useRouter();
  useEffect(() => {
    if (shown.has(renderedAt)) router.refresh();
    else shown.add(renderedAt);
    const onVisible = () => { if (document.visibilityState === "visible") router.refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [renderedAt, router]);
  return null;
}
