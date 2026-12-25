import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/notification-actions", () => ({ getPushDeviceState: vi.fn(), registerPushDevice: vi.fn(), removePushDevice: vi.fn(), sendTestPush: vi.fn(), setPushDeviceScope: vi.fn() }));
import { deviceOnMeta } from "@/components/settings/device-notifications";
import { nothingSwitchedOn } from "@/components/settings/notifications-tab";

const ALL_OFF = "000000000";
const SAVED = "2026-12-01T09:00:00.000Z";
const LATER = "2026-12-01T09:05:00.000Z";

describe("the device card's status line", () => {
  it("says a device on everything gets nothing while no switch is stored as on", () => {
    expect(deviceOnMeta("all", nothingSwitchedOn(ALL_OFF, SAVED, null))).toBe("On · nothing switched on below");
    expect(deviceOnMeta("all", nothingSwitchedOn("100000000", SAVED, null))).toBe("On");
  });

  it("keeps plain On for a device that gets only problems", () => {
    expect(deviceOnMeta("problems", nothingSwitchedOn(ALL_OFF, SAVED, null))).toBe("On");
  });

  it("counts the four the first device switched on until newer stored switches arrive", () => {
    // Just switched on: the page still holds the switches stored before, all off.
    expect(nothingSwitchedOn(ALL_OFF, SAVED, SAVED)).toBe(false);
    // The same with nothing stored before.
    expect(nothingSwitchedOn(ALL_OFF, "", "")).toBe(false);
    // The refresh shows the four the server switched on.
    expect(nothingSwitchedOn("100100011", LATER, SAVED)).toBe(false);
  });

  it("says nothing is switched on once all are saved off, also when the refresh in between was not shown", () => {
    // The stored switches hold the same values as before the device was switched on, but they are newer.
    expect(deviceOnMeta("all", nothingSwitchedOn(ALL_OFF, LATER, SAVED))).toBe("On · nothing switched on below");
  });
});
