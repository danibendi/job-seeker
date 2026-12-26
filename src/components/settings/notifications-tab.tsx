"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { DeviceNotifications } from "@/components/settings/device-notifications";
import { ALL_NOTIFICATION_SWITCHES, FIRST_DEVICE_SWITCHES } from "@/lib/notification-messages";
import { wakeAfterSubmit } from "@/lib/router-wake";

/**
 * No kind is stored as on (`switches` holds "1" or "0" per switch, `savedAt` is when they were last
 * stored), and the first device has not switched four on since: `switchedOnAt` is when the server
 * stored those four as on, so they count as on for as long as the page holds older stored switches,
 * and not once it holds newer ones, whatever they are. Both are ISO dates from the server ("" for
 * nothing stored yet), which sort as text.
 */
export function nothingSwitchedOn(switches: string, savedAt: string, switchedOnAt: string | null) {
  return !switches.includes("1") && !(switchedOnAt !== null && savedAt < switchedOnAt);
}

/**
 * Whether the first device's answer may tick its four kinds in the page. Not when What to send was
 * submitted after the request went out: the browser sends one action at a time, so that save is
 * stored after the four, and the form must keep what she saved. Nor when the page already holds
 * switches stored after the four (`savedAt` later than `switchedOnAt`): a save made elsewhere that a
 * refresh has shown. Ticking then would show four kinds as on that are stored as off, and her next
 * save would switch them on again unseen.
 */
export function ticksFirstDeviceKinds(savedAt: string, switchedOnAt: string, savedSinceAsked: boolean) {
  return !savedSinceAsked && savedAt <= switchedOnAt;
}

/** What the What to send form follows: the stored time its switches last took their values from, and the switches she has changed herself since. */
export type Following = { savedAt: string; touched: ReadonlySet<string> };

/**
 * The page receives stored switches (a refresh). When they were stored later than the ones the form
 * last followed, every switch she has not changed herself takes its stored value: `set`, by name.
 * The save may be her own, the first device's four kinds, or one made in another tab or on another
 * device. A box ticked or cleared in the page does not follow a refreshed form by itself, so without
 * this the form could show switches that differ from the stored ones and her next save would write
 * them unseen. A switch she changed herself stays as she left it.
 */
export function followStored(following: Following, savedAt: string, switches: string): { following: Following; set: Record<string, boolean> } {
  if (savedAt <= following.savedAt) return { following, set: {} };
  const set = Object.fromEntries(ALL_NOTIFICATION_SWITCHES.flatMap((name, index) => following.touched.has(name) ? [] : [[name, switches[index] === "1"] as const]));
  return { following: { savedAt, touched: following.touched }, set };
}

/** She changed a switch herself: it is hers until she saves. */
export function touchedSwitch(following: Following, name: string): Following {
  return { savedAt: following.savedAt, touched: new Set(following.touched).add(name) };
}

/** She submitted the form: what it holds is on its way to the store, so every switch follows the store again. */
export function submittedSwitches(following: Following): Following {
  return { savedAt: following.savedAt, touched: new Set() };
}

/**
 * The device card and the What to send card. When the first device switches
 * four kinds on, their checkboxes are ticked in the page at once and the page
 * is refreshed as well. Waiting for the refresh was not enough: a refresh
 * after an action is sometimes not shown (see useRefreshAfterAction in
 * linkedin-card-actions.tsx), and the switches then still read off, so a save
 * switched the four kinds off again unseen. Redrawing the form when the stored
 * values arrive could also wipe a switch toggled in the meantime. The answer
 * can arrive late, so it ticks nothing once a newer save exists (see
 * ticksFirstDeviceKinds). Whatever the page ticked, the switches she has not
 * changed herself take their stored values whenever a newer save shows up
 * (see followStored).
 */
export function NotificationsTab({ publicKey, switches, savedAt, children }: { publicKey: string | null; switches: string; savedAt: string; children: React.ReactNode }) {
  const router = useRouter();
  const wrapper = useRef<HTMLDivElement>(null);
  // When the server stored the first device's four kinds as on. It comes from the server with the answer, not from this page:
  // turning on waits for the permission prompt, and the page's own stored switches can change in the meantime.
  const [switchedOnAt, setSwitchedOnAt] = useState<string | null>(null);
  // Whether What to send was submitted since the request to register this device went out; the answer can arrive many renders later.
  const savedSinceAsked = useRef(false);
  const following = useRef<Following>({ savedAt, touched: new Set() });
  const box = (name: string) => wrapper.current?.querySelector<HTMLInputElement>(`input[type="checkbox"][name="${name}"]`);

  // A layout effect, so an answer cannot arrive between a render with newer switches and this.
  useLayoutEffect(() => {
    const next = followStored(following.current, savedAt, switches);
    following.current = next.following;
    for (const [name, on] of Object.entries(next.set)) {
      const input = box(name);
      if (input) input.checked = on;
    }
  }, [savedAt, switches]);

  function switchedOn(at: string) {
    if (ticksFirstDeviceKinds(following.current.savedAt, at, savedSinceAsked.current)) {
      for (const name of FIRST_DEVICE_SWITCHES) {
        const input = box(name);
        // The default too: the form goes back to its defaults after a save, and they are stale until the refresh shows.
        if (input) { input.checked = true; input.defaultChecked = true; }
      }
    }
    setSwitchedOnAt(at);
    // The wake started when the request went out, and the answer can take longer than it lasts (DEV-140).
    wakeAfterSubmit();
    router.refresh();
  }

  // The only form in here is What to send (the children); its submit and change events bubble to this wrapper.
  return <div className="stack" ref={wrapper}
    onSubmit={() => { savedSinceAsked.current = true; following.current = submittedSwitches(following.current); }}
    onChange={(event) => { following.current = touchedSwitch(following.current, (event.target as HTMLInputElement).name); }}>
    <DeviceNotifications publicKey={publicKey} nothingSwitchedOn={nothingSwitchedOn(switches, savedAt, switchedOnAt)}
      onRegistering={() => { savedSinceAsked.current = false; }} onSwitchedOn={switchedOn} />
    {children}
  </div>;
}
