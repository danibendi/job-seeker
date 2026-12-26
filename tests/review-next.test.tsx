import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/actions", () => ({ addFeedback: vi.fn(), undoDecision: vi.fn(), addPassReasons: vi.fn() }));
import { ReviewNext } from "@/components/review-next";
(globalThis as typeof globalThis & { React: typeof React }).React = React;

function notices(movedToClosed: { posting_closed: number; not_seen_open: number }) {
  const html = renderToStaticMarkup(<ReviewNext rows={[]} size={5} total={0} hidden={1} movedToClosed={movedToClosed} assistantLabel="Assistant" />);
  return (href: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g)].filter((link) => link[1] === href).map((link) => link[2].replace(/ <span style="display:block">/g, "\n").replace(/<[^>]+>/g, ""));
}

describe("Review next on Home", () => {
  it("makes each notice under the list one link over its whole line", () => {
    const text = notices({ posting_closed: 0, not_seen_open: 3 });
    expect(text("/pipeline?stage=closed")).toEqual(["3 roles moved to Closed in the past 7 days · show\nnot seen open for 30 days"]);
    expect(text("/pipeline?stage=sourced&amp;min=0")).toEqual(["1 low-fit role hidden · show"]);
  });

  it("gives each closed role only its own reason", () => {
    expect(notices({ posting_closed: 1, not_seen_open: 0 })("/pipeline?stage=closed")).toEqual(["1 role moved to Closed in the past 7 days · show\nposting closed"]);
    expect(notices({ posting_closed: 36, not_seen_open: 15 })("/pipeline?stage=closed")).toEqual(["51 roles moved to Closed in the past 7 days · show\n36 posting closed, 15 not seen open for 30 days"]);
    expect(notices({ posting_closed: 0, not_seen_open: 0 })("/pipeline?stage=closed")).toEqual([]);
  });
});
