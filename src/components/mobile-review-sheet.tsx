"use client";

import { useState, useSyncExternalStore } from "react";
import { ListChecks } from "lucide-react";
import { Sheet } from "@/components/sheet";
import { Button } from "@/components/ui/button";

/** The longest the button waits for the page's fonts. */
const FONT_WAIT_MS = 1_000;
let settled = false;
/** The page's own fonts are in use, or did not come in time. A title above can take another number of lines with them, which moves the button. */
const isSettled = () => (settled ||= document.fonts?.status !== "loading");
function whenSettled(onChange: () => void) {
  let listening = true;
  const settle = () => { settled = true; if (listening) onChange(); };
  const timer = setTimeout(settle, FONT_WAIT_MS);
  void Promise.resolve(document.fonts?.ready).then(settle, settle);
  return () => { listening = false; clearTimeout(timer); };
}

/**
 * The phone's way into a proposal. On a slow connection the page is visible seconds before its
 * scripts run, and a tap on the button then did nothing (DEV-220). Until it can open the sheet and
 * stays where it is, the button's place shows the same loading block as the rest of the page.
 */
export function MobileReviewSheet({ pendingCount, title, children }: { pendingCount: number; title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const ready = useSyncExternalStore(whenSettled, isSettled, () => false);
  return <div className="only-mobile" style={{ marginBottom: 12 }}>
    {ready ? <Button className={pendingCount ? "btn-primary btn-block" : "btn-secondary btn-block"} type="button" onClick={() => setOpen(true)}><ListChecks aria-hidden />{pendingCount ? `Review ${pendingCount} proposed ${pendingCount === 1 ? "change" : "changes"}` : "Proposed changes"}</Button> : <div className="skeleton" style={{ height: 44 }} aria-hidden />}
    <Sheet open={open} onClose={() => setOpen(false)} title={title} initialFocus="button.btn-good">{children}</Sheet>
  </div>;
}
