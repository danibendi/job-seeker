import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/actions", () => ({ addFeedback: vi.fn(), undoDecision: vi.fn(), addPassReasons: vi.fn() }));
import { MovedToClosed } from "@/components/moved-to-closed";
import { ReviewNext } from "@/components/review-next";
import { SectionLink } from "@/components/section-link";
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

describe("Review next, where Home's To review number lands", () => {
  const row = (id: string) => ({ id, title: `Role ${id}`, company: "Fernhollow", initials: "F", meta: "Fernhollow · Remote", fitScore: 80, reasons: [] });
  const render = (count: number, total: number) => renderToStaticMarkup(<ReviewNext rows={Array.from({ length: count }, (_, index) => row(String(index)))} size={5} total={total} hidden={0} assistantLabel="Assistant" />);

  it("is the target of the number's link, takes focus and has a name", () => {
    const html = render(3, 3);
    expect(html).toContain('<section class="section" id="review-next" tabindex="-1" aria-labelledby="review-next-title">');
    expect(html).toContain('<h2 id="review-next-title">Review next</h2>');
    expect(renderToStaticMarkup(<SectionLink className="hero-stat" section="review-next">11</SectionLink>)).toBe('<a class="hero-stat" href="#review-next">11</a>');
  });

  it("links to all of them when the number is larger than the list", () => {
    expect(links(render(6, 11), "/pipeline?stage=sourced")).toEqual(["All 11"]);
    // The list holds every role the number counts: no link is needed.
    expect(links(render(5, 5), "/pipeline?stage=sourced")).toEqual([]);
    // The number counts a role the list does not hold (decided here, put back to review elsewhere): the link leads to it.
    expect(links(render(0, 1), "/pipeline?stage=sourced")).toEqual(["All 1"]);
    expect(links(render(2, 3), "/pipeline?stage=sourced")).toEqual(["All 3"]);
  });
});
