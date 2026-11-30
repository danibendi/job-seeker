import { describe, expect, it } from "vitest";
import { movedRoute } from "../src/lib/moved-routes";
import { isPublicPath } from "../src/lib/public-paths";

describe("middleware public paths", () => {
  it("allows the login page and authentication endpoints", () => {
    expect(isPublicPath("/login")).toBe(true);
    expect(isPublicPath("/api/auth/login")).toBe(true);
    expect(isPublicPath("/manifest.webmanifest")).toBe(true);
    expect(isPublicPath("/icons/icon-192.png")).toBe(true);
    expect(isPublicPath("/sw.js")).toBe(true);
    expect(isPublicPath("/api/auth/logout")).toBe(true);
    expect(isPublicPath("/api/linkedin/ingest")).toBe(true);
  });

  it("continues to protect application and lookalike paths", () => {
    expect(isPublicPath("/jobs")).toBe(false);
    expect(isPublicPath("/api/authentic")).toBe(false);
  });

  it("sends the Activity tabs that moved to the Operator page", () => {
    const base = "https://app.example";
    expect(movedRoute(new URL("/activity?tab=tasks", base))?.href).toBe(`${base}/operator`);
    expect(movedRoute(new URL("/activity?tab=runs", base))?.href).toBe(`${base}/operator?tab=log`);
    expect(movedRoute(new URL("/activity?tab=searches", base))).toBeNull();
    expect(movedRoute(new URL("/operator?tab=tasks", base))).toBeNull();
    for (const tab of ["constructor", "toString", "__proto__"]) expect(movedRoute(new URL(`/activity?tab=${tab}`, base))).toBeNull();
  });
});
