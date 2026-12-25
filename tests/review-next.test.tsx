import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/actions", () => ({ addFeedback: vi.fn(), undoDecision: vi.fn(), addPassReasons: vi.fn() }));
import { ReviewNext } from "@/components/review-next";
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("Review next on Home", () => {
  it("makes each notice under the list one link over its whole line", () => {
    const html = renderToStaticMarkup(<ReviewNext rows={[]} size={5} total={0} hidden={1} movedToClosed={3} assistantLabel="Assistant" />);
    const text = (href: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g)].filter((link) => link[1] === href).map((link) => link[2].replace(/<[^>]+>/g, ""));
    expect(text("/pipeline?stage=closed")).toEqual(["3 roles moved to Closed in the past 7 days · show"]);
    expect(text("/pipeline?stage=sourced&amp;min=0")).toEqual(["1 low-fit role hidden · show"]);
  });
});
