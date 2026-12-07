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

  it("waits for a pending navigation before helping a form submitted meanwhile", () => {
    wake.wakeAfterNavigation("/activity?tab=requests", "push");
    vi.advanceTimersByTime(1_000);
    wake.wakeAfterSubmit();

    // Still the navigation's wait: fast until 30 s after the submission, then every five seconds.
    expect(rendersDuring(29_000)).toBe(116);
    expect(rendersDuring(10_000)).toBe(5);
    // The navigation lands; Next then runs the submission, which gets its own 30-second wait.
    location.href = "http://app.test/activity?tab=requests";
    expect(rendersDuring(1_000)).toBe(0); // the next tick (at 41 s) notices the landing
    expect(rendersDuring(30_000)).toBe(119);
    expect(rendersDuring(10_000)).toBe(0);
  });

  it("keeps going when an in-page anchor changes only the fragment of a pending tab click", () => {
    wake.wakeAfterNavigation("/activity?tab=timeline", "push");
    expect(rendersDuring(250)).toBe(1);

    location.href = "http://app.test/activity?tab=tasks#task-1"; // the plain "Held task" anchor
    expect(rendersDuring(1_000)).toBe(4);

    location.href = "http://app.test/activity?tab=timeline";
    expect(rendersDuring(5_000)).toBe(0);
  });

  it("stops when a link that only changes the fragment lands", () => {
    wake.wakeAfterNavigation("/activity?tab=tasks#task-1", "push"); // "Parent search"
    expect(rendersDuring(1_000)).toBe(4);

    location.href = "http://app.test/activity?tab=tasks#task-1";
    expect(rendersDuring(5_000)).toBe(0);
  });

  it("keeps going when a different fragment appears before a fragment-only link lands", () => {
    wake.wakeAfterNavigation("/activity?tab=tasks#task-1", "push"); // "Parent search"
    expect(rendersDuring(250)).toBe(1);

    location.href = "http://app.test/activity?tab=tasks#task-2"; // "Held task" clicked meanwhile
    expect(rendersDuring(1_000)).toBe(4);

    location.href = "http://app.test/activity?tab=tasks#task-1";
    expect(rendersDuring(5_000)).toBe(0);
  });

  it("keeps a queued form submission's wait when a newer navigation replaces the pending one", () => {
    wake.wakeAfterNavigation("/activity?tab=timeline", "push");
    wake.wakeAfterSubmit();
    wake.wakeAfterNavigation("/activity?tab=requests", "push");
    vi.advanceTimersByTime(1_000);

    location.href = "http://app.test/activity?tab=requests";
    expect(rendersDuring(250)).toBe(0); // this tick notices the landing and starts the submission's wait
    expect(rendersDuring(30_000)).toBe(119);
    expect(rendersDuring(10_000)).toBe(0);
  });

  it("keeps a form submitted during a same-address update when a tab click replaces that update", () => {
    wake.wakeAfterNavigation("/activity?tab=tasks", "replace"); // the tab already shown, reloading
    wake.wakeAfterSubmit();
    wake.wakeAfterNavigation("/activity?tab=requests", "push");
    vi.advanceTimersByTime(1_000);

    location.href = "http://app.test/activity?tab=requests";
    expect(rendersDuring(250)).toBe(0);
    expect(rendersDuring(30_000)).toBe(119);
    expect(rendersDuring(10_000)).toBe(0);
  });

  it("keeps helping a form submitted behind a navigation to the address already shown", () => {
    wake.wakeAfterNavigation("/activity?tab=requests", "push"); // the tab already shown
    location.href = "http://app.test/activity?tab=requests";
    wake.wakeAfterNavigation("/activity?tab=requests", "push");
    vi.advanceTimersByTime(1_000);
    wake.wakeAfterSubmit(); // Retry, queued behind that navigation

    // That navigation's landing cannot be seen, so the navigation's schedule continues past 30 s.
    expect(rendersDuring(29_000)).toBe(116);
    expect(rendersDuring(60_000)).toBe(15);
    expect(rendersDuring(4 * 60_000)).toBe(42); // stops five minutes after the navigation started
    expect(rendersDuring(60_000)).toBe(0);
  });

  it("gives a second form submission its own 30 seconds, even near the navigation's limit", () => {
    wake.wakeAfterNavigation("/activity?tab=requests", "push"); // the tab already shown
    location.href = "http://app.test/activity?tab=requests";
    wake.wakeAfterNavigation("/activity?tab=requests", "push");
    vi.advanceTimersByTime(1_000);
    wake.wakeAfterSubmit();
    vi.advanceTimersByTime(297_000); // t = 298 s, two seconds before the navigation's limit
    wake.wakeAfterSubmit(); // a second Retry

    expect(rendersDuring(1_000)).toBe(4);
    expect(rendersDuring(29_000)).toBe(115);
    expect(rendersDuring(10_000)).toBe(0);
  });

  it("keeps a queued submission's longer wait when a navigation to the address already shown replaces the pending one", () => {
    wake.wakeAfterNavigation("/activity?tab=timeline", "push");
    wake.wakeAfterSubmit(); // Retry, queued behind the tab click
    wake.wakeAfterNavigation("/activity?tab=tasks", "replace"); // the tab already shown

    expect(rendersDuring(30_000)).toBe(120);
    expect(rendersDuring(60_000)).toBe(12);
    expect(rendersDuring(4 * 60_000)).toBe(41); // stops five minutes after that navigation started
    expect(rendersDuring(60_000)).toBe(0);
  });

  it("starts a queued form submission's wait on Back or Forward", () => {
    wake.wakeAfterNavigation("/activity?tab=timeline", "push");
    wake.wakeAfterSubmit();
    location.href = "http://app.test/activity?tab=runs";
    wake.wakeAfterNavigation("/activity?tab=runs", "traverse");

    expect(rendersDuring(30_000)).toBe(119);
    expect(rendersDuring(10_000)).toBe(0);
  });

  it("stops a pending navigation's wait on Back or Forward", () => {
    wake.wakeAfterNavigation("/jobs/1", "push");
    expect(rendersDuring(1_000)).toBe(4);

    wake.wakeAfterNavigation("/activity?tab=timeline", "traverse");
    expect(rendersDuring(60_000)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives a newer navigation to the same address its own 30-second wait", () => {
    wake.wakeAfterNavigation("/jobs/1", "push");
    vi.advanceTimersByTime(1_000);
    wake.wakeAfterNavigation("/activity?tab=tasks", "replace");

    expect(rendersDuring(30_000)).toBe(119);
    expect(rendersDuring(60_000)).toBe(0);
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
