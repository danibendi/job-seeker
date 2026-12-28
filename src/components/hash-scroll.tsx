"use client";

import { useEffect } from "react";

function linkedElement(hash: string) {
  try {
    return document.getElementById(decodeURIComponent(hash.slice(1)));
  } catch {
    return null; // A malformed fragment such as #%E0 names no element.
  }
}

/**
 * Marks the task card the address points to, so it stands out from the cards around it (DEV-264).
 * An address that names no card, such as the Tasks tab's, leaves none marked.
 */
function markTask(hash: string) {
  const card = linkedElement(hash);
  for (const marked of document.querySelectorAll('[id^="task-"][aria-current]')) marked.removeAttribute("aria-current");
  if (card?.id.startsWith("task-")) card.setAttribute("aria-current", "true");
}

/**
 * Scrolls to the element named by the URL's #fragment once the page has
 * rendered. The page streams in after the browser's own fragment scroll, so
 * links such as Show more (#more-searches) and old task links (#task-…) would
 * otherwise stay at the top. A linked task's card is marked as well, also when
 * the link is on this page.
 */
export function HashScroll() {
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      if (!window.location.hash) return;
      linkedElement(window.location.hash)?.scrollIntoView({ block: "start" });
      markTask(window.location.hash);
    });
    // Next.js links change the fragment without a hashchange event, so follow the click itself.
    const followClick = (event: MouseEvent) => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (link && link.origin === window.location.origin && link.pathname === window.location.pathname) markTask(link.hash);
    };
    // Back, Forward and an edited address.
    const followAddress = () => markTask(window.location.hash);
    document.addEventListener("click", followClick);
    window.addEventListener("hashchange", followAddress);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("click", followClick);
      window.removeEventListener("hashchange", followAddress);
    };
  }, []);
  return null;
}
