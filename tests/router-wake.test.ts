import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// DEV-140: Next 15.5's bundled React can leave a navigation waiting after its page data has
// arrived, until anything else updates the page. These tests pin the re-renders that make it
// land, with an address that only changes when a test says the navigation landed.

type RouterWake = typeof import("@/lib/router-wake");

const location = { href: "http://app.test/activity?tab=tasks" };
let wake: RouterWake;
let renders: ReturnType<typeof vi.fn>;
let disconnect: () => void;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  location.href = "http://app.test/activity?tab=tasks";
  vi.stubGlobal("window", { location });
  wake = await import("@/lib/router-wake");
  renders = vi.fn();
  disconnect = wake.connectRouterWake(renders);
});

afterEach(() => {
  disconnect();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function rendersDuring(ms: number): number {
  const before = renders.mock.calls.length;
  vi.advanceTimersByTime(ms);
  return renders.mock.calls.length - before;
}

describe("router wake (DEV-140)", () => {
  it("re-renders four times a second while a tab click has not landed", () => {
    wake.wakeAfterNavigation("/activity?tab=requests", "push");

    expect(rendersDuring(1_000)).toBe(4);
  });

  it("stops once the address changes", () => {
    wake.wakeAfterNavigation("/activity?tab=requests", "push");
    expect(rendersDuring(250)).toBe(1);

    location.href = "http://app.test/activity?tab=requests";
    expect(rendersDuring(60_000)).toBe(0);
  });

  it("keeps helping a slow navigation every five seconds after 30 seconds, for at most five minutes", () => {
    wake.wakeAfterNavigation("/jobs/1", "push");

    expect(rendersDuring(30_000)).toBe(120);
    expect(rendersDuring(30_000)).toBe(6);
    expect(rendersDuring(4 * 60_000)).toBe(47);
    expect(rendersDuring(60_000)).toBe(0);
  });

  it("stops after 30 seconds when the address is not expected to change", () => {
    wake.wakeAfterNavigation("/activity?tab=tasks", "push");

    expect(rendersDuring(30_000)).toBe(119);
    expect(rendersDuring(60_000)).toBe(0);
  });

  it("helps a form submission for 30 seconds", () => {
    wake.wakeAfterSubmit();

    expect(rendersDuring(30_000)).toBe(119);
    expect(rendersDuring(60_000)).toBe(0);
  });

  it("keeps a pending navigation's longer wait when a form is submitted meanwhile", () => {
    wake.wakeAfterNavigation("/activity?tab=requests", "push");
    vi.advanceTimersByTime(1_000);
    wake.wakeAfterSubmit();

    expect(rendersDuring(30_000)).toBe(120);
    expect(rendersDuring(10_000)).toBe(2);
  });

  it("does nothing for Back and Forward", () => {
    wake.wakeAfterNavigation("/activity?tab=timeline", "traverse");

    expect(rendersDuring(5_000)).toBe(0);
  });

  it("stops when the component leaves the page, and does nothing before it mounts", () => {
    wake.wakeAfterNavigation("/activity?tab=requests", "push");
    disconnect();
    expect(rendersDuring(5_000)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    wake.wakeAfterNavigation("/activity?tab=requests", "push");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is started by Next.js for every navigation", async () => {
    const instrumentation = await import("@/instrumentation-client");

    expect(instrumentation.onRouterTransitionStart).toBe(wake.wakeAfterNavigation);
  });
});
