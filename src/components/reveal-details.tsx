"use client";

/**
 * A folded part that shows its first lines when it is opened at the bottom edge
 * of the screen, not only a turned arrow. How many is its summary's scroll
 * margin. Closed from further down, it brings its summary back into view.
 */
export function RevealDetails(props: React.ComponentProps<"details">) {
  return <details {...props} onToggle={({ currentTarget: details }) => {
    const summary = details.querySelector("summary");
    // In the upper half, "nearest" moves the page only when the top edge is out of view.
    if (!summary || (!details.open && summary.getBoundingClientRect().bottom > innerHeight / 2)) return;
    summary.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }} />;
}
