"use client";

/**
 * A link to a section further down the same page. It brings the section into view and moves focus
 * there itself, and leaves the address as it is. With "#section" kept in the address, a refresh
 * that fails (a phone losing signal for a moment) makes Next.js reload an address that only jumps
 * within the page, and the page stops updating (see forgetLinkedinFragment). The href stays for a
 * new tab; the section takes the fragment off again when a page opens with it.
 */
export function SectionLink({ section, className, children }: { section: string; className?: string; children: React.ReactNode }) {
  return <a className={className} href={`#${section}`} onClick={(event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = document.getElementById(section);
    if (!target) return;
    event.preventDefault();
    target.scrollIntoView();
    // The section takes focus (it has tabIndex -1), so the next Tab continues from it and a screen reader announces it.
    target.focus({ preventScroll: true });
  }}>{children}</a>;
}
