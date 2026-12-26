import { describe, expect, it, vi } from "vitest";
import { ALL_NOTIFICATION_SWITCHES } from "@/lib/notification-messages";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/notification-actions", () => ({ getPushDeviceState: vi.fn(), registerPushDevice: vi.fn(), removePushDevice: vi.fn(), sendTestPush: vi.fn(), setPushDeviceScope: vi.fn() }));
import { deviceOnMeta } from "@/components/settings/device-notifications";
import { changedSwitch, firstDeviceStored, followStored, newerStored, nothingSwitchedOn, shownFrom, type Shown, type Stored } from "@/components/settings/notifications-tab";

const SAVED = "2026-12-01T09:00:00.000Z";
const LATER = "2026-12-01T09:05:00.000Z";
const LATEST = "2026-12-01T09:09:00.000Z";
const FOUR = ["highFitJobs", "requestAnswered", "tailoringReady", "automationFailures"];
/** The switches stored at a time, by the names that are on. */
const stored = (savedAt: string, ...on: string[]): Stored => ({ savedAt, switches: ALL_NOTIFICATION_SWITCHES.map((key) => (on.includes(key) ? "1" : "0")).join("") });
const onIn = (shown: Shown) => Object.keys(shown.on).filter((name) => shown.on[name]).sort();
const sorted = (...names: string[]) => [...names].sort();

describe("the device card's status line", () => {
  it("says a device on everything gets nothing while no switch is stored as on", () => {
    expect(deviceOnMeta("all", nothingSwitchedOn(stored(SAVED)))).toBe("On · nothing switched on below");
    expect(deviceOnMeta("all", nothingSwitchedOn(stored(SAVED, "highFitJobs")))).toBe("On");
  });

  it("keeps plain On for a device that gets only problems", () => {
    expect(deviceOnMeta("problems", nothingSwitchedOn(stored(SAVED)))).toBe("On");
  });

  it("counts the four the first device switched on while the page holds older stored switches", () => {
    // Just switched on: the page still holds the switches stored before, all off. The answer is the newer report.
    expect(nothingSwitchedOn(newerStored(stored(SAVED), firstDeviceStored(LATER)))).toBe(false);
    // The same with nothing stored before.
    expect(nothingSwitchedOn(newerStored(stored(""), firstDeviceStored(LATER)))).toBe(false);
    // Another save from before the device was switched on (say a changed score) shows while or after the permission prompt.
    expect(nothingSwitchedOn(newerStored(stored("2026-12-01T09:02:00.000Z"), firstDeviceStored(LATER)))).toBe(false);
    // The refresh shows the four the server switched on.
    expect(nothingSwitchedOn(newerStored(firstDeviceStored(LATER), stored(LATER, ...FOUR)))).toBe(false);
    expect(firstDeviceStored(LATER)).toEqual(stored(LATER, ...FOUR));
  });

  it("says nothing is switched on once all are saved off afterwards, also when the refresh in between was not shown", () => {
    // The stored switches hold the same values as before the device was switched on, but they are newer than the switching on.
    const known = newerStored(stored(SAVED), firstDeviceStored(LATER));
    expect(deviceOnMeta("all", nothingSwitchedOn(newerStored(known, stored(LATEST))))).toBe("On · nothing switched on below");
    // In the other order too: the answer arrives after the page already holds the newer save.
    expect(deviceOnMeta("all", nothingSwitchedOn(newerStored(stored(LATEST), firstDeviceStored(LATER))))).toBe("On · nothing switched on below");
  });

  it("does not go back to an older report that arrives late", () => {
    // All saved off at the latest time; a slower refresh from before then shows the four as on.
    const known = newerStored(stored(LATEST), stored(LATER, ...FOUR));
    expect(deviceOnMeta("all", nothingSwitchedOn(known))).toBe("On · nothing switched on below");
  });
});

describe("the first device's answer reaches the What to send form", () => {
  it("ticks the four while the form holds the switches stored before, and changes nothing when a refresh showed them first", () => {
    expect(onIn(followStored(shownFrom(stored(SAVED)), firstDeviceStored(LATER)))).toEqual(sorted(...FOUR));
    expect(onIn(followStored(shownFrom(stored("")), firstDeviceStored(LATER)))).toEqual(sorted(...FOUR));
    const refreshed = followStored(shownFrom(stored(SAVED)), stored(LATER, ...FOUR));
    expect(followStored(refreshed, firstDeviceStored(LATER))).toBe(refreshed);
  });

  it("ends with what she saved when she saved What to send after the request went out", () => {
    // The order that went wrong: the server stores the four as on, she saves only the weekly digest (the browser
    // sends one action at a time, so her save is stored after the four), then the first answer arrives.
    const hers = changedSwitch(shownFrom(stored(SAVED)), "weeklyDigest", true);
    // The answer first, her save still on its way: the form shows what is stored now, and her own switch as she set it.
    const answered = followStored(hers, firstDeviceStored(LATER));
    expect(onIn(answered)).toEqual(sorted("weeklyDigest", ...FOUR));
    // Her save is stored and shown: the four it stored as off go off, and nothing is left to write unseen.
    const saved = followStored(answered, stored(LATEST, "weeklyDigest"));
    expect(onIn(saved)).toEqual(["weeklyDigest"]);
    expect(saved.hers.size).toBe(0);
    // Her save shown first, the answer late: the answer is the older report and changes nothing.
    const savedFirst = followStored(hers, stored(LATEST, "weeklyDigest"));
    expect(followStored(savedFirst, firstDeviceStored(LATER))).toBe(savedFirst);
    expect(onIn(savedFirst)).toEqual(["weeklyDigest"]);
  });

  it("leaves the form alone when the page already holds switches stored after the four", () => {
    // A save made in another tab or on another device, shown by a refresh before the answer arrived.
    const elsewhere = followStored(shownFrom(stored(SAVED)), stored(LATEST));
    expect(followStored(elsewhere, firstDeviceStored(LATER))).toBe(elsewhere);
    expect(onIn(elsewhere)).toEqual([]);
    // The card agrees with the untouched form.
    expect(deviceOnMeta("all", nothingSwitchedOn(newerStored(stored(LATEST), firstDeviceStored(LATER))))).toBe("On · nothing switched on below");
  });

  it("does not tick a switch she ticked and cleared again while the answer was on its way", () => {
    const hers = changedSwitch(changedSwitch(shownFrom(stored(SAVED)), "highFitJobs", true), "highFitJobs", false);
    const answered = followStored(hers, firstDeviceStored(LATER));
    expect(answered.on.highFitJobs).toBe(false);
    expect(onIn(answered)).toEqual(sorted(...FOUR.filter((name) => name !== "highFitJobs")));
    // A newer save elsewhere with everything off agrees with her, and the switch follows the store again from there.
    const off = followStored(answered, stored(LATEST));
    expect(onIn(off)).toEqual([]);
    expect(off.hers.size).toBe(0);
    expect(followStored(off, stored("2026-12-01T09:10:00.000Z", "highFitJobs")).on.highFitJobs).toBe(true);
  });

  it("keeps the four when an older report arrives after the answer", () => {
    // The answer says the four were stored at the later time; a slower refresh from before then still shows all off.
    const answered = followStored(shownFrom(stored("")), firstDeviceStored(LATER));
    expect(followStored(answered, stored(SAVED))).toBe(answered);
    expect(onIn(answered)).toEqual(sorted(...FOUR));
  });
});

describe("the What to send switches follow the store", () => {
  it("changes nothing while the page holds the switches it already followed, or older ones", () => {
    const shown = shownFrom(stored(LATER, ...FOUR));
    expect(followStored(shown, stored(LATER, ...FOUR))).toBe(shown);
    expect(followStored(shown, stored(SAVED))).toBe(shown);
  });

  it("gives every switch its stored value when a newer save arrives, not only the four the first device ticked", () => {
    // This tab's first device switched four on; another tab then saved only the search summary.
    // The four must go and the summary must come on, or this tab's next save would switch it off again.
    const ticked = followStored(shownFrom(stored(SAVED)), firstDeviceStored(LATER));
    const followed = followStored(ticked, stored(LATEST, "dailySummary"));
    expect(Object.keys(followed.on).sort()).toEqual(sorted(...ALL_NOTIFICATION_SWITCHES));
    expect(onIn(followed)).toEqual(["dailySummary"]);
    expect(followed.savedAt).toBe(LATEST);
  });

  it("goes on following after the first newer save", () => {
    // The other tab saves only high-fit roles, then everything off. The second save must clear high-fit roles here too.
    const first = followStored(shownFrom(stored(SAVED)), stored(LATER, "highFitJobs"));
    expect(onIn(first)).toEqual(["highFitJobs"]);
    const second = followStored(first, stored(LATEST));
    expect(second.on.highFitJobs).toBe(false);
    expect(onIn(second)).toEqual([]);
  });

  it("leaves a switch she changed herself as she set it, until the store holds it", () => {
    const hers = changedSwitch(shownFrom(stored(SAVED)), "weeklyDigest", true);
    const arrived = followStored(hers, stored(LATER, ...FOUR));
    expect(arrived.on.weeklyDigest).toBe(true);
    expect(onIn(arrived)).toEqual(sorted("weeklyDigest", ...FOUR));
    expect([...arrived.hers]).toEqual(["weeklyDigest"]);
    // Her save stores what the form holds, so afterwards every switch follows the store again, hers included.
    const saved = followStored(arrived, stored(LATEST, "weeklyDigest", ...FOUR));
    expect(saved.hers.size).toBe(0);
    expect(followStored(saved, stored("2026-12-01T09:10:00.000Z", ...FOUR)).on.weeklyDigest).toBe(false);
  });

  it("keeps a switch she changed while her save was on its way, and one from before a save that failed", () => {
    // She saves only high-fit roles, then ticks the weekly digest before the save answers. Her save is shown: the digest stays ticked and hers.
    const saving = changedSwitch(changedSwitch(shownFrom(stored(SAVED)), "highFitJobs", true), "weeklyDigest", true);
    const saved = followStored(saving, stored(LATER, "highFitJobs"));
    expect(onIn(saved)).toEqual(sorted("highFitJobs", "weeklyDigest"));
    expect([...saved.hers]).toEqual(["weeklyDigest"]);
    // A save elsewhere that switches the digest on agrees with her; one after that switching it off is followed.
    const agreed = followStored(saved, stored(LATEST, "highFitJobs", "weeklyDigest"));
    expect(agreed.hers.size).toBe(0);
    expect(followStored(agreed, stored("2026-12-01T09:10:00.000Z", "highFitJobs")).on.weeklyDigest).toBe(false);
    // A save that failed stores nothing, so no report follows it and her switches stay as she set them; a save elsewhere does not take them.
    const failed = changedSwitch(shownFrom(stored(SAVED)), "dailySummary", true);
    expect(onIn(followStored(failed, stored(LATER, "highFitJobs")))).toEqual(sorted("dailySummary", "highFitJobs"));
  });

  it("ignores a change to a field that is not one of the switches", () => {
    const shown = shownFrom(stored(SAVED));
    expect(changedSwitch(shown, "minimumFitScore", true)).toBe(shown);
  });
});
