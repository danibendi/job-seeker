import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/actions", () => ({ addFeedback: vi.fn(), undoDecision: vi.fn(), addPassReasons: vi.fn() }));
import { MovedToClosed } from "@/components/moved-to-closed";
import { ReviewNext } from "@/components/review-next";
(globalThis as typeof globalThis & { React: typeof React }).React = React;

/** The text of each link to `href`, with a line break where a block starts. */
const links = (html: string, href: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g)].filter((link) => link[1] === href).map((link) => link[2].replace(/ <span style="display:block">/g, "\n").replace(/<[^>]+>/g, ""));
const closed = (posting_closed: number, not_seen_open: number) => links(renderToStaticMarkup(<MovedToClosed counts={{ posting_closed, not_seen_open }} />), "/pipeline?stage=closed");

describe("Home's notices", () => {
  it("makes each notice one link over its whole line", () => {
    expect(closed(0, 3)).toEqual(["3 roles moved to Closed in the past 7 days · show\nnot seen open for 30 days"]);
    const review = renderToStaticMarkup(<ReviewNext rows={[]} size={5} total={0} hidden={1} assistantLabel="Assistant" />);
    expect(links(review, "/pipeline?stage=sourced&amp;min=0")).toEqual(["1 low-fit role hidden · show"]);
  });

  it("gives each closed role only its own reason", () => {
    expect(closed(1, 0)).toEqual(["1 role moved to Closed in the past 7 days · show\nposting closed"]);
    expect(closed(36, 15)).toEqual(["51 roles moved to Closed in the past 7 days · show\n36 posting closed, 15 not seen open for 30 days"]);
    expect(closed(0, 0)).toEqual([]);
  });
});
