import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/notification-actions", () => ({ getPushDeviceState: vi.fn(), registerPushDevice: vi.fn(), removePushDevice: vi.fn(), sendTestPush: vi.fn(), setPushDeviceScope: vi.fn() }));
import { deviceOnMeta } from "@/components/settings/device-notifications";
import { nothingSwitchedOn, ticksFirstDeviceKinds } from "@/components/settings/notifications-tab";

const ALL_OFF = "000000000";
const SAVED = "2026-12-01T09:00:00.000Z";
const LATER = "2026-12-01T09:05:00.000Z";
const LATEST = "2026-12-01T09:09:00.000Z";

describe("the device card's status line", () => {
  it("says a device on everything gets nothing while no switch is stored as on", () => {
    expect(deviceOnMeta("all", nothingSwitchedOn(ALL_OFF, SAVED, null))).toBe("On · nothing switched on below");
    expect(deviceOnMeta("all", nothingSwitchedOn("100000000", SAVED, null))).toBe("On");
  });

  it("keeps plain On for a device that gets only problems", () => {
    expect(deviceOnMeta("problems", nothingSwitchedOn(ALL_OFF, SAVED, null))).toBe("On");
  });

  it("counts the four the first device switched on while the page holds older stored switches", () => {
    // Just switched on: the page still holds the switches stored before, all off.
    expect(nothingSwitchedOn(ALL_OFF, SAVED, LATER)).toBe(false);
    // The same with nothing stored before.
    expect(nothingSwitchedOn(ALL_OFF, "", LATER)).toBe(false);
    // Another save from before the device was switched on (say a changed score) shows while or after the permission prompt.
    expect(nothingSwitchedOn(ALL_OFF, "2026-12-01T09:02:00.000Z", LATER)).toBe(false);
    // The refresh shows the four the server switched on.
    expect(nothingSwitchedOn("100100011", LATER, LATER)).toBe(false);
  });

  it("says nothing is switched on once all are saved off afterwards, also when the refresh in between was not shown", () => {
    // The stored switches hold the same values as before the device was switched on, but they are newer than the switching on.
    expect(deviceOnMeta("all", nothingSwitchedOn(ALL_OFF, LATEST, LATER))).toBe("On · nothing switched on below");
  });
});

describe("ticking the first device's four kinds when its answer arrives", () => {
  it("ticks them while the page holds the switches stored before, or the four themselves", () => {
    expect(ticksFirstDeviceKinds(SAVED, LATER, false)).toBe(true);
    expect(ticksFirstDeviceKinds("", LATER, false)).toBe(true);
    // A refresh showed the four before the answer was handled.
    expect(ticksFirstDeviceKinds(LATER, LATER, false)).toBe(true);
  });

  it("leaves the form alone when she saved What to send after the request went out and the answer came late", () => {
    // The order that went wrong: the server stores the four as on, she saves everything off, then the first answer
    // arrives. Her save is still on its way, so the page holds the older stored time; ticking would undo it at her next save.
    expect(ticksFirstDeviceKinds(SAVED, LATER, true)).toBe(false);
    // The same once her save has been stored and shown.
    expect(ticksFirstDeviceKinds(LATEST, LATER, true)).toBe(false);
  });

  it("leaves the form alone when the page already holds switches stored after the four", () => {
    // A save made in another tab or on another device, shown by a refresh before the answer arrived.
    expect(ticksFirstDeviceKinds(LATEST, LATER, false)).toBe(false);
    // The card agrees with the untouched form.
    expect(deviceOnMeta("all", nothingSwitchedOn(ALL_OFF, LATEST, LATER))).toBe("On · nothing switched on below");
  });
});
