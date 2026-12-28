import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ALL_NOTIFICATION_SWITCHES, FIRST_DEVICE_SWITCHES } from "@/lib/notification-messages";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/notification-actions", () => ({ getPushDeviceState: vi.fn(), registerPushDevice: vi.fn(), removePushDevice: vi.fn(), sendTestPush: vi.fn(), setPushDeviceScope: vi.fn() }));
vi.mock("@/lib/actions", () => ({ updateNotificationPreferences: vi.fn() }));
import { deviceOnMeta } from "@/components/settings/device-notifications";
import { changed, failed, FORM_FIELDS, heard, newerStored, nothingSwitchedOn, NotificationsTab, saved, shownValue, storedValue, submitted, type Held } from "@/components/settings/notifications-tab";
import type { StoredPreferences } from "@/lib/notification-actions";
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const SAVED = "2026-12-01T09:00:00.000Z";
const LATER = "2026-12-01T09:05:00.000Z";
const LATEST = "2026-12-01T09:09:00.000Z";
const AFTER = "2026-12-01T09:10:00.000Z";
const FOUR = ["highFitJobs", "requestAnswered", "tailoringReady", "automationFailures"];
/** What is stored at a time, by the names of the switches that are on. The answer to switching the first device on is such a report, with the four on. */
const stored = (savedAt: string, ...on: string[]): StoredPreferences => ({ savedAt, switches: ALL_NOTIFICATION_SWITCHES.map((key) => (on.includes(key) ? "1" : "0")).join(""), minimumFitScore: 85, interviewReminderHours: 24 });
/** A form that has heard one report and holds no change of hers. */
const holding = (report: StoredPreferences): Held => ({ stored: report, hers: {}, sending: [] });
const tick = (held: Held, name: string) => changed(held, name, "on");
const clear = (held: Held, name: string) => changed(held, name, "");
/** The switches the form shows as on. */
const onIn = (held: Held) => ALL_NOTIFICATION_SWITCHES.filter((name) => shownValue(held, name) === "on").sort();
/** What a submit sends: every field as the form shows it then. */
const sentFrom = (held: Held) => Object.fromEntries(FORM_FIELDS.map((name) => [name, shownValue(held, name)]));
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
    expect(nothingSwitchedOn(newerStored(stored(SAVED), stored(LATER, ...FOUR)))).toBe(false);
    // The same with nothing stored before.
    expect(nothingSwitchedOn(newerStored(stored(""), stored(LATER, ...FOUR)))).toBe(false);
    // Another save from before the device was switched on (say a changed score) shows while or after the permission prompt.
    expect(nothingSwitchedOn(newerStored(stored("2026-12-01T09:02:00.000Z"), stored(LATER, ...FOUR)))).toBe(false);
    // The refresh shows the four the server switched on.
    expect(nothingSwitchedOn(newerStored(stored(LATER, ...FOUR), stored(LATER, ...FOUR)))).toBe(false);
  });

  it("says nothing is switched on once all are saved off afterwards, also when the refresh in between was not shown", () => {
    // The stored switches hold the same values as before the device was switched on, but they are newer than the switching on.
    const known = newerStored(stored(SAVED), stored(LATER, ...FOUR));
    expect(deviceOnMeta("all", nothingSwitchedOn(newerStored(known, stored(LATEST))))).toBe("On · nothing switched on below");
    // In the other order too: the answer arrives after the page already holds the newer save.
    expect(deviceOnMeta("all", nothingSwitchedOn(newerStored(stored(LATEST), stored(LATER, ...FOUR))))).toBe("On · nothing switched on below");
  });

  it("does not go back to an older report that arrives late", () => {
    // All saved off at the latest time; a slower refresh from before then shows the four as on.
    const known = newerStored(stored(LATEST), stored(LATER, ...FOUR));
    expect(deviceOnMeta("all", nothingSwitchedOn(known))).toBe("On · nothing switched on below");
  });

  it("follows her own save from its answer, before the page is read again", () => {
    // The card reads the newest report the form holds, and the answer to her save is one. She clears the four and saves.
    const cleared = FOUR.reduce(clear, heard(holding(stored(SAVED)), stored(LATER, ...FOUR)));
    const off = saved(submitted(cleared), stored(LATEST));
    expect(deviceOnMeta("all", nothingSwitchedOn(off.stored))).toBe("On · nothing switched on below");
  });
});

describe("the first device's answer reaches the What to send form", () => {
  it("is about the four kinds the server switches on for a first device", () => {
    expect([...FIRST_DEVICE_SWITCHES].sort()).toEqual([...FOUR].sort());
  });

  it("ticks the four while the form holds the switches stored before, and changes nothing when a refresh showed them first", () => {
    expect(onIn(heard(holding(stored(SAVED)), stored(LATER, ...FOUR)))).toEqual(sorted(...FOUR));
    expect(onIn(heard(holding(stored("")), stored(LATER, ...FOUR)))).toEqual(sorted(...FOUR));
    const refreshed = heard(holding(stored(SAVED)), stored(LATER, ...FOUR));
    expect(heard(refreshed, stored(LATER, ...FOUR))).toBe(refreshed);
  });

  it("shows the row the server stored, also when it holds more than the four", () => {
    // A save from elsewhere switched the weekly digest on between the server's read and its write, so the row holds five.
    const answer = stored(LATER, "weeklyDigest", ...FOUR);
    const answered = heard(holding(stored(SAVED)), answer);
    expect(onIn(answered)).toEqual(sorted("weeklyDigest", ...FOUR));
    // The page data that follows holds the same row and changes nothing.
    expect(heard(answered, stored(LATER, "weeklyDigest", ...FOUR))).toBe(answered);
  });

  it("ends with what she saved when she saved What to send after the request went out", () => {
    // The order that went wrong: the server stores the four as on, she saves only the weekly digest (the browser
    // sends one action at a time, so her save is stored after the four), then the first answer arrives.
    const sending = submitted(tick(holding(stored(SAVED)), "weeklyDigest"));
    expect(sentFrom(sending)).toMatchObject({ weeklyDigest: "on", highFitJobs: "" });
    // The answer first, her save still on its way: the form shows what is stored now, and her own switch as she set it.
    const answered = heard(sending, stored(LATER, ...FOUR));
    expect(onIn(answered)).toEqual(sorted("weeklyDigest", ...FOUR));
    // Her save answers: the four it stored as off go off, and nothing is left to write unseen.
    const done = saved(answered, stored(LATEST, "weeklyDigest"));
    expect(onIn(done)).toEqual(["weeklyDigest"]);
    expect(done.hers).toEqual({});
    // Her save answers first, the first device's answer late: that one is the older report and changes nothing.
    const savedFirst = saved(sending, stored(LATEST, "weeklyDigest"));
    expect(heard(savedFirst, stored(LATER, ...FOUR))).toBe(savedFirst);
    expect(onIn(savedFirst)).toEqual(["weeklyDigest"]);
    expect(savedFirst).toEqual(done);
  });

  it("leaves the form alone when the page already holds switches stored after the four", () => {
    // A save made in another tab or on another device, shown by a refresh before the answer arrived.
    const elsewhere = heard(holding(stored(SAVED)), stored(LATEST));
    expect(heard(elsewhere, stored(LATER, ...FOUR))).toBe(elsewhere);
    expect(onIn(elsewhere)).toEqual([]);
    // The card agrees with the untouched form.
    expect(deviceOnMeta("all", nothingSwitchedOn(heard(elsewhere, stored(LATER, ...FOUR)).stored))).toBe("On · nothing switched on below");
  });

  it("does not tick a switch she ticked and cleared again while the answer was on its way", () => {
    const hers = clear(tick(holding(stored(SAVED)), "highFitJobs"), "highFitJobs");
    const answered = heard(hers, stored(LATER, ...FOUR));
    expect(shownValue(answered, "highFitJobs")).toBe("");
    expect(onIn(answered)).toEqual(sorted(...FOUR.filter((name) => name !== "highFitJobs")));
    // A newer save elsewhere with everything off is followed. The switch stays hers all the same: a report never
    // releases it, so one after that switching it on does not tick it under her.
    const off = heard(answered, stored(LATEST));
    expect(onIn(off)).toEqual([]);
    expect(off.hers).toEqual({ highFitJobs: "" });
    expect(shownValue(heard(off, stored(AFTER, "highFitJobs")), "highFitJobs")).toBe("");
    // Her save stores it as she set it. From there it follows the store again.
    const done = saved(submitted(off), stored(AFTER));
    expect(done.hers).toEqual({});
    expect(shownValue(heard(done, stored("2026-12-01T09:11:00.000Z", "highFitJobs")), "highFitJobs")).toBe("on");
  });

  it("keeps the four when an older report arrives after the answer", () => {
    // The answer says the four were stored at the later time; a slower refresh from before then still shows all off.
    const answered = heard(holding(stored("")), stored(LATER, ...FOUR));
    expect(heard(answered, stored(SAVED))).toBe(answered);
    expect(onIn(answered)).toEqual(sorted(...FOUR));
  });
});

describe("the What to send fields follow the store", () => {
  it("changes nothing while the page holds the report it already followed, or an older one", () => {
    const held = holding(stored(LATER, ...FOUR));
    expect(heard(held, stored(LATER, ...FOUR))).toBe(held);
    expect(heard(held, stored(SAVED))).toBe(held);
  });

  it("gives every switch its stored value when a newer save arrives, not only the four the first device ticked", () => {
    // This tab's first device switched four on; another tab then saved only the search summary.
    // The four must go and the summary must come on, or this tab's next save would switch it off again.
    const ticked = heard(holding(stored(SAVED)), stored(LATER, ...FOUR));
    const followed = heard(ticked, stored(LATEST, "dailySummary"));
    for (const name of ALL_NOTIFICATION_SWITCHES) expect(shownValue(followed, name)).toBe(name === "dailySummary" ? "on" : "");
    expect(onIn(followed)).toEqual(["dailySummary"]);
    expect(followed.stored.savedAt).toBe(LATEST);
  });

  it("goes on following after the first newer save", () => {
    // The other tab saves only high-fit roles, then everything off. The second save must clear high-fit roles here too.
    const first = heard(holding(stored(SAVED)), stored(LATER, "highFitJobs"));
    expect(onIn(first)).toEqual(["highFitJobs"]);
    const second = heard(first, stored(LATEST));
    expect(shownValue(second, "highFitJobs")).toBe("");
    expect(onIn(second)).toEqual([]);
  });

  it("follows the score and the reminder hours too", () => {
    const first = holding(stored(SAVED));
    expect([shownValue(first, "minimumFitScore"), shownValue(first, "interviewReminderHours")]).toEqual(["85", "24"]);
    const second = heard(first, { ...stored(LATER), minimumFitScore: 60, interviewReminderHours: 2 });
    expect([shownValue(second, "minimumFitScore"), shownValue(second, "interviewReminderHours")]).toEqual(["60", "2"]);
  });

  it("leaves a switch she changed herself as she set it, until her save stores it", () => {
    const hers = tick(holding(stored(SAVED)), "weeklyDigest");
    const arrived = heard(hers, stored(LATER, ...FOUR));
    expect(shownValue(arrived, "weeklyDigest")).toBe("on");
    expect(onIn(arrived)).toEqual(sorted("weeklyDigest", ...FOUR));
    expect(arrived.hers).toEqual({ weeklyDigest: "on" });
    // Her save stores what the form holds, so afterwards every switch follows the store again, hers included.
    expect(sentFrom(arrived)).toMatchObject({ weeklyDigest: "on", highFitJobs: "on", dailySummary: "" });
    const done = saved(submitted(arrived), stored(LATEST, "weeklyDigest", ...FOUR));
    expect(done.hers).toEqual({});
    expect(shownValue(heard(done, stored(AFTER, ...FOUR)), "weeklyDigest")).toBe("");
  });

  it("keeps a switch she changed while her save was on its way", () => {
    // She saves only high-fit roles, then ticks the weekly digest before the save answers. The save answers: the digest stays ticked and hers.
    const sending = submitted(tick(holding(stored(SAVED)), "highFitJobs"));
    const done = saved(tick(sending, "weeklyDigest"), stored(LATER, "highFitJobs"));
    expect(onIn(done)).toEqual(sorted("highFitJobs", "weeklyDigest"));
    expect(done.hers).toEqual({ weeklyDigest: "on" });
    // A save elsewhere that switches the digest on happens to agree with her, and one after that switches it off. Neither
    // is her save, so the digest stays as she set it; the other switches follow.
    const agreed = heard(done, stored(LATEST, "highFitJobs", "weeklyDigest"));
    expect(agreed.hers).toEqual({ weeklyDigest: "on" });
    const off = heard(agreed, stored(AFTER, "dailySummary"));
    expect(onIn(off)).toEqual(sorted("dailySummary", "weeklyDigest"));
    // Her next save stores it, and then it follows.
    const next = saved(submitted(off), stored("2026-12-01T09:11:00.000Z", "dailySummary", "weeklyDigest"));
    expect(next.hers).toEqual({});
    expect(onIn(heard(next, stored("2026-12-01T09:12:00.000Z")))).toEqual([]);
  });

  it("keeps a switch she changed and then set back while her save was on its way", () => {
    // She saves the digest on, then clears it before the save answers: the store holds it on, the form keeps it off and hers.
    const sending = submitted(tick(holding(stored(SAVED)), "weeklyDigest"));
    const done = saved(clear(sending, "weeklyDigest"), stored(LATER, "weeklyDigest"));
    expect(onIn(done)).toEqual([]);
    expect(done.hers).toEqual({ weeklyDigest: "" });
    // Cleared and ticked again before the save answers: it holds what the save carried, but her last change came after
    // the submit, so it stays hers and a newer save elsewhere that switches it off does not untick it.
    const again = saved(tick(clear(sending, "weeklyDigest"), "weeklyDigest"), stored(LATER, "weeklyDigest"));
    expect(again.hers).toEqual({ weeklyDigest: "on" });
    expect(onIn(heard(again, stored(LATEST)))).toEqual(["weeklyDigest"]);
  });

  it("keeps every change of hers when a save fails", () => {
    // A save that fails stores nothing, so the form holds what it held. A save elsewhere does not take her fields.
    const edited = changed(tick(holding(stored(SAVED)), "followUpsDue"), "minimumFitScore", "55");
    expect(failed(submitted(edited))).toEqual(edited);
    const after = heard(failed(submitted(edited)), { ...stored(LATER, "highFitJobs"), minimumFitScore: 70 });
    expect(onIn(after)).toEqual(sorted("followUpsDue", "highFitJobs"));
    expect(shownValue(after, "minimumFitScore")).toBe("55");
    expect(after.hers).toEqual({ followUpsDue: "on", minimumFitScore: "55" });
    // The retry goes through and stores both.
    expect(sentFrom(after)).toMatchObject({ followUpsDue: "on", highFitJobs: "on", minimumFitScore: "55" });
    const done = saved(submitted(after), { ...stored(LATEST, "followUpsDue", "highFitJobs"), minimumFitScore: 55 });
    expect(done.hers).toEqual({});
    expect(onIn(done)).toEqual(sorted("followUpsDue", "highFitJobs"));
    expect(shownValue(done, "minimumFitScore")).toBe("55");
  });

  it("shows the score as the server stored it once her save went through", () => {
    // The field allows "055"; the server stores 55.
    const typed = changed(holding(stored(SAVED)), "minimumFitScore", "055");
    expect(shownValue(typed, "minimumFitScore")).toBe("055");
    const done = saved(submitted(typed), { ...stored(LATER), minimumFitScore: 55 });
    expect(shownValue(done, "minimumFitScore")).toBe("55");
  });

  it("ignores a change to something that is not a field of the form", () => {
    const held = holding(stored(SAVED));
    expect(changed(held, "device-scope", "all")).toBe(held);
    expect(storedValue(stored(SAVED), "device-scope")).toBe("");
  });
});

describe("the answer to her save and the other reports, in either order", () => {
  it("keeps a switch she ticked after submitting when the first device's older answer arrives before her save's", () => {
    // The first device's answer is held back. She submits the weekly digest alone, then ticks high-fit roles while the save is on its way.
    const editing = tick(submitted(tick(holding(stored(SAVED)), "weeklyDigest")), "highFitJobs");
    // The first device's answer holds high-fit roles as on, which agrees with her tick; it must not release it.
    const answerFirst = saved(heard(editing, stored(LATER, ...FOUR)), stored(LATEST, "weeklyDigest"));
    expect(onIn(answerFirst)).toEqual(sorted("highFitJobs", "weeklyDigest"));
    expect(answerFirst.hers).toEqual({ highFitJobs: "on" });
    // Her save's answer first, the first device's after it: the same form.
    const saveFirst = heard(saved(editing, stored(LATEST, "weeklyDigest")), stored(LATER, ...FOUR));
    expect(saveFirst).toEqual(answerFirst);
  });

  it("stops treating a saved switch as hers when the page only ever shows a newer save from elsewhere", () => {
    // This tab saves the weekly digest on. Another tab saves everything off before this tab's page is read again,
    // so the only page data this tab gets is the other tab's.
    const sending = submitted(tick(holding(stored(SAVED)), "weeklyDigest"));
    const done = heard(saved(sending, stored(LATER, "weeklyDigest")), stored(LATEST));
    expect(onIn(done)).toEqual([]);
    expect(done.hers).toEqual({});
    // Later refreshes leave it off, and the next save sends it off.
    expect(onIn(heard(done, stored(AFTER)))).toEqual([]);
    expect(sentFrom(done).weeklyDigest).toBe("");
    // The other tab's page data first, then her save's answer: the same form.
    expect(saved(heard(sending, stored(LATEST)), stored(LATER, "weeklyDigest"))).toEqual(done);
  });

  it("releases her switch on her save's answer, not on page data that holds the same", () => {
    // Her save is stored and the page shows it before the answer is handled: the switch is still hers until the answer.
    const sending = submitted(tick(holding(stored(SAVED)), "weeklyDigest"));
    const shownFirst = heard(sending, stored(LATER, "weeklyDigest"));
    expect(shownFirst.hers).toEqual({ weeklyDigest: "on" });
    const done = saved(shownFirst, stored(LATER, "weeklyDigest"));
    expect(done.hers).toEqual({});
    expect(done).toEqual(saved(sending, stored(LATER, "weeklyDigest")));
  });
});

describe("the What to send form as the server sends it", () => {
  const html = renderToStaticMarkup(createElement(NotificationsTab, { publicKey: null, stored: { ...stored(SAVED, "highFitJobs", "weeklyDigest"), minimumFitScore: 70, interviewReminderHours: 12 } }));
  const formTag = html.match(/<form[^>]*>/)?.[0] ?? "";
  const field = (name: string) => html.match(new RegExp(`<(?:input|select)[^>]*\\sname="${name}"[^>]*>`))?.[0] ?? "";

  it("draws every field its save reads, holding what is stored", () => {
    for (const name of ALL_NOTIFICATION_SWITCHES) {
      expect(field(name)).toContain('type="checkbox"');
      expect(field(name).includes('checked=""')).toBe(name === "highFitJobs" || name === "weeklyDigest");
    }
    expect(field("minimumFitScore")).toContain('value="70"');
    expect(field("interviewReminderHours")).not.toBe("");
    expect([...html.matchAll(/<option[^>]*selected=""[^>]*>/g)].map((match) => match[0])).toEqual(['<option value="12" selected="">']);
    expect(FORM_FIELDS.every((name) => field(name) !== "")).toBe(true);
  });

  it("has no form action, so nothing puts its fields back after a save, and posts if the browser ever submits it", () => {
    expect(formTag).toContain('method="post"');
    expect(formTag).not.toContain("action=");
  });

  it("cannot be submitted before its script runs", () => {
    // A disabled default button also blocks submitting with the Enter key.
    const submits = [...html.matchAll(/<button[^>]*type="submit"[^>]*>/g)].map((match) => match[0]);
    expect(submits).toHaveLength(1);
    expect(submits[0]).toMatch(/\sdisabled=""/);
  });
});
