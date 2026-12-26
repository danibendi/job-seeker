import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/lib/actions", () => ({ addAgency: vi.fn(), addWatchlistSource: vi.fn(), removeWatchlistSource: vi.fn(), updateAgency: vi.fn(), updateWatchlistSource: vi.fn() }));
import { SourceEditor } from "@/components/directory";
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("Stop watching on a Watchlist site", () => {
  it("is a plain button that asks first: one tap removes nothing", () => {
    const html = renderToStaticMarkup(<SourceEditor source={{ id: "source-1", cadence: "daily" }} />);
    const stop = html.match(/<button[^>]*>(?:<svg.*?<\/svg>)?Stop watching<\/button>/)?.[0] ?? "";
    expect(stop).toContain('type="button"');
    // The only form on show saves how often the site is checked; the one that removes it appears with Yes and No.
    expect(html.match(/<form/g)).toHaveLength(1);
    expect(html).not.toContain("Yes, stop watching");
  });
});
