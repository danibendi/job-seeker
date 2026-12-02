"use client";

import { useEffect } from "react";

/**
 * Scrolls to the element named by the URL's #fragment once the page has
 * rendered. The page streams in after the browser's own fragment scroll, so
 * links such as Show more (#more-searches) and old task links (#task-…) would
 * otherwise stay at the top.
 */
export function HashScroll() {
  useEffect(() => {
    let id: string;
    try {
      id = decodeURIComponent(window.location.hash.slice(1));
    } catch {
      return; // A malformed fragment such as #%E0 names no element.
    }
    if (!id) return;
    const frame = window.requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "start" }));
    return () => window.cancelAnimationFrame(frame);
  }, []);
  return null;
}
