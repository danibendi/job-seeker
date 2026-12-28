"use client";

import { useEffect, useRef } from "react";
import { openedRowScrollDelta } from "@/components/reveal-row";

/** The part of the window not covered by the sticky app bar or the phone's bottom navigation. */
function visibleArea() {
  const bar = document.querySelector(".appbar")?.getBoundingClientRect();
  const tabbar = document.querySelector(".tabbar")?.getBoundingClientRect();
  return {
    top: bar && bar.height > 0 ? Math.max(0, bar.bottom) : 0,
    bottom: tabbar && tabbar.height > 0 ? Math.min(window.innerHeight, tabbar.top) : window.innerHeight,
  };
}

/**
 * The Watchlist rows. A row opened near the bottom of the screen scrolls into view whole. The
 * rows are the shared Disclosure, left as it is for the other pages; `toggle` does not bubble, so
 * the wrapper listens in the capture phase.
 */
export function WatchlistRows({ children }: { children: React.ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = list.current;
    if (!element) return;
    const onToggle = (event: Event) => {
      const row = event.target;
      if (!(row instanceof HTMLDetailsElement) || !row.open || !row.classList.contains("disclosure")) return;
      const delta = openedRowScrollDelta(row.getBoundingClientRect(), visibleArea());
      if (delta === 0) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      window.scrollBy({ top: delta, behavior: reduced ? "auto" : "smooth" });
    };
    element.addEventListener("toggle", onToggle, true);
    return () => element.removeEventListener("toggle", onToggle, true);
  }, []);
  return <div ref={list}>{children}</div>;
}
