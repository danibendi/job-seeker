import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/notification-actions", () => ({ getPushDeviceState: vi.fn(), registerPushDevice: vi.fn(), removePushDevice: vi.fn(), sendTestPush: vi.fn(), setPushDeviceScope: vi.fn() }));
import { deviceOnMeta } from "@/components/settings/device-notifications";
import { nothingSwitchedOn } from "@/components/settings/notifications-tab";

const ALL_OFF = "000000000";

describe("the device card's status line", () => {
  it("says a device on everything gets nothing while no switch is stored as on", () => {
    expect(deviceOnMeta("all", nothingSwitchedOn(ALL_OFF, null))).toBe("On · nothing switched on below");
    expect(deviceOnMeta("all", nothingSwitchedOn("100000000", null))).toBe("On");
  });

  it("keeps plain On for a device that gets only problems", () => {
    expect(deviceOnMeta("problems", nothingSwitchedOn(ALL_OFF, null))).toBe("On");
  });

  it("counts the four the first device switched on until newer stored switches arrive", () => {
    expect(nothingSwitchedOn(ALL_OFF, ALL_OFF)).toBe(false);
    expect(nothingSwitchedOn("100100011", ALL_OFF)).toBe(false);
  });
});
