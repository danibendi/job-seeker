import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({ Manrope: () => ({ variable: "manrope" }), Bricolage_Grotesque: () => ({ variable: "bricolage" }) }));
vi.mock("@/components/navigation", () => ({ Navigation: () => null }));
vi.mock("@/components/pwa-install", () => ({ PwaInstall: () => null }));
vi.mock("@/components/router-wake", () => ({ RouterWake: () => React.createElement("i", { "data-router-wake": "" }) }));
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("root layout (DEV-140)", () => {
  it("mounts RouterWake on every page, so stalled navigations are retried", async () => {
    const { default: RootLayout } = await import("@/app/layout");

    expect(renderToStaticMarkup(<RootLayout><p>page</p></RootLayout>)).toContain("data-router-wake");
  });
});
