import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/actions", () => ({ addFeedback: vi.fn(), undoDecision: vi.fn(), addPassReasons: vi.fn() }));
import { ReviewNext } from "@/components/review-next";
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("Review next on Home", () => {
  it("makes the whole notice about roles moved to Closed one link", () => {
    const html = renderToStaticMarkup(<ReviewNext rows={[]} size={5} total={0} hidden={0} movedToClosed={3} assistantLabel="Assistant" />);
    const links = [...html.matchAll(/<a [^>]*href="\/pipeline\?stage=closed"[^>]*>(.*?)<\/a>/g)];
    expect(links).toHaveLength(1);
    expect(links[0][1].replace(/<[^>]+>/g, "")).toBe("3 roles moved to Closed in the past 7 days · show");
  });
});
