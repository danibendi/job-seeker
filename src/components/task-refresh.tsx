"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { mayRefresh } from "@/lib/page-refresh";
/** Refreshes the page on a timer while work is moving. A tick that falls while the page is hidden or the device is offline is skipped (see `mayRefresh`); the page refreshes as soon as the device is online again. */
export function TaskRefresh({ active, intervalMs = 5000 }: { active: boolean; intervalMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const refresh = () => { if (mayRefresh(document, navigator)) router.refresh(); };
    const timer = window.setInterval(refresh, intervalMs);
    window.addEventListener("online", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("online", refresh); };
  }, [active, intervalMs, router]);
  return null;
}
