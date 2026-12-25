"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";

/** Keeps a long run of rows short: the rows beyond the first few wait behind one row that names how many there are. */
export function FoldedRows({ label, children }: { label: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const place = useRef<{ list: Element | null; before: Element | null } | null>(null);
  // The button goes away when the rows appear, so keyboard focus moves to the first of them instead of being lost.
  useEffect(() => {
    if (!open || !place.current) return;
    const first = place.current.before ? place.current.before.nextElementSibling : place.current.list?.firstElementChild;
    const target = first?.matches("a[href], button") ? first : first?.querySelector("a[href], button");
    place.current = null;
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }, [open]);
  if (open) return <>{children}</>;
  return <button type="button" className="row interactive" onClick={(event) => { place.current = { list: event.currentTarget.parentElement, before: event.currentTarget.previousElementSibling }; setOpen(true); }}>
    <span className="menu-icon"><ChevronDown aria-hidden /></span>
    <span className="title">{label}</span>
  </button>;
}
