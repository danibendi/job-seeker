"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { DeviceNotifications } from "@/components/settings/device-notifications";
import { ALL_NOTIFICATION_SWITCHES, FIRST_DEVICE_SWITCHES } from "@/lib/notification-messages";
import { wakeAfterSubmit } from "@/lib/router-wake";

/**
 * A report of the stored switches: "1" or "0" per switch in ALL_NOTIFICATION_SWITCHES order, and when
 * they were stored. The time is an ISO date from the server ("" for nothing stored yet), which sorts as text.
 */
export type Stored = { savedAt: string; switches: string };

/** The newer of two reports. They can arrive out of order (a slow refresh after a quick one), and an older one never replaces a newer one. */
export function newerStored(known: Stored, report: Stored): Stored {
  return report.savedAt > known.savedAt ? report : known;
}

/** What the server stored when the first device switched its four kinds on. It does that only while every switch is off, so this is all of them. */
export function firstDeviceStored(switchedOnAt: string): Stored {
  const four: readonly string[] = FIRST_DEVICE_SWITCHES;
  return { savedAt: switchedOnAt, switches: ALL_NOTIFICATION_SWITCHES.map((name) => (four.includes(name) ? "1" : "0")).join("") };
}

/** No kind is stored as on, so a device set to everything gets nothing. */
export function nothingSwitchedOn(stored: Stored) {
  return !stored.switches.includes("1");
}

/** What the What to send form shows: each switch, the stored time they last followed, and the switches she changed herself that the store does not hold yet. */
export type Shown = { savedAt: string; on: Readonly<Record<string, boolean>>; hers: ReadonlySet<string> };

export function shownFrom(stored: Stored): Shown {
  return { savedAt: stored.savedAt, on: Object.fromEntries(ALL_NOTIFICATION_SWITCHES.map((name, index) => [name, stored.switches[index] === "1"])), hers: new Set() };
}

/**
 * A report of the stored switches reaches the form: her own save, the first device's four kinds, or a
 * save made in another tab or on another device. When it is newer than the one the form last followed,
 * every switch takes its stored value, except one she changed herself to something else. That one stays
 * hers until the store holds what she set (her save went through, or a save elsewhere agrees), so a
 * change made while a save is on its way, or before a save that failed, is not lost. A box ticked or
 * cleared in the page does not follow a refreshed form by itself; without this the form could show
 * switches that differ from the stored ones, and her next save would write them unseen.
 */
export function followStored(shown: Shown, stored: Stored): Shown {
  if (stored.savedAt <= shown.savedAt) return shown;
  const on: Record<string, boolean> = {};
  const hers = new Set<string>();
  ALL_NOTIFICATION_SWITCHES.forEach((name, index) => {
    const value = stored.switches[index] === "1";
    const keep = shown.hers.has(name) && shown.on[name] !== value;
    on[name] = keep ? shown.on[name] : value;
    if (keep) hers.add(name);
  });
  return { savedAt: stored.savedAt, on, hers };
}

/** She changed a switch herself. */
export function changedSwitch(shown: Shown, name: string, on: boolean): Shown {
  if (!(name in shown.on)) return shown;
  return { savedAt: shown.savedAt, on: { ...shown.on, [name]: on }, hers: new Set(shown.hers).add(name) };
}

/**
 * The device card and the What to send card. The page keeps the newest stored switches it has heard
 * of, from its own data or from the first device's answer (which says the four kinds were stored as
 * on, and when), and the form follows them (see followStored). The answer is used as well as the
 * refresh it starts because a refresh can fail or show late, and the switches would then still read
 * off, so a save would switch the four kinds off again unseen.
 */
export function NotificationsTab({ publicKey, switches, savedAt, children }: { publicKey: string | null; switches: string; savedAt: string; children: React.ReactNode }) {
  const router = useRouter();
  const wrapper = useRef<HTMLDivElement>(null);
  const [known, setKnown] = useState<Stored>({ savedAt, switches });
  const stored = newerStored(known, { savedAt, switches });
  if (stored !== known) setKnown(stored);
  const shown = useRef<Shown | null>(null);
  const box = (name: string) => wrapper.current?.querySelector<HTMLInputElement>(`input[type="checkbox"][name="${name}"]`);

  // After every render, and before the browser paints or handles another event. The form's boxes are not redrawn from
  // `shown`: the page draws them from its own data, and after a save the browser puts each back to its default. So each
  // box and its default are set here, which also makes going back to the defaults change nothing.
  useLayoutEffect(() => {
    if (!shown.current) {
      // First time: a box she changed before the page was ready is hers.
      shown.current = shownFrom(stored);
      for (const name of ALL_NOTIFICATION_SWITCHES) {
        const input = box(name);
        if (input && input.checked !== shown.current.on[name]) shown.current = changedSwitch(shown.current, name, input.checked);
      }
    }
    shown.current = followStored(shown.current, stored);
    for (const name of ALL_NOTIFICATION_SWITCHES) {
      const input = box(name);
      if (input) { input.checked = shown.current.on[name]; input.defaultChecked = shown.current.on[name]; }
    }
  });

  function switchedOn(at: string) {
    setKnown((before) => newerStored(before, firstDeviceStored(at)));
    // The wake started when the request went out, and the answer can take longer than it lasts (DEV-140).
    wakeAfterSubmit();
    router.refresh();
  }

  // The only form in here is What to send (the children); its change events bubble to this wrapper.
  return <div className="stack" ref={wrapper} onChange={(event) => {
    const input = event.target as HTMLInputElement;
    if (!shown.current || input.type !== "checkbox" || !(input.name in shown.current.on)) return;
    shown.current = changedSwitch(shown.current, input.name, input.checked);
    input.defaultChecked = input.checked;
  }}>
    <DeviceNotifications publicKey={publicKey} nothingSwitchedOn={nothingSwitchedOn(stored)} onSwitchedOn={switchedOn} />
    {children}
  </div>;
}
