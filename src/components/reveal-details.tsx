"use client";

/** A folded part that shows its first lines when it is opened at the bottom edge of the screen, not only a turned arrow. How many is its summary's scroll margin. */
export function RevealDetails(props: React.ComponentProps<"details">) {
  return <details {...props} onToggle={({ currentTarget: details }) => {
    if (details.open) details.querySelector("summary")?.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }} />;
}
