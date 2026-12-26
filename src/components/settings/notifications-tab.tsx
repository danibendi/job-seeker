"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { DeviceNotifications } from "@/components/settings/device-notifications";
import { FIRST_DEVICE_SWITCHES } from "@/lib/notification-messages";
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

/**
 * The device card and the What to send card. When the first device switches
 * four kinds on, their checkboxes are ticked in the page at once and the page
 * is refreshed as well. Waiting for the refresh was not enough: a refresh
 * after an action is sometimes not shown (see useRefreshAfterAction in
 * linkedin-card-actions.tsx), and the switches then still read off, so a save
 * switched the four kinds off again unseen. Redrawing the form when the stored
 * values arrive could also wipe a switch toggled in the meantime. The answer
 * can arrive late, so it ticks nothing once a newer save exists (see
 * ticksFirstDeviceKinds).
 */
export function NotificationsTab({ publicKey, switches, savedAt, children }: { publicKey: string | null; switches: string; savedAt: string; children: React.ReactNode }) {
  const router = useRouter();
  const wrapper = useRef<HTMLDivElement>(null);
  // When the server stored the first device's four kinds as on. It comes from the server with the answer, not from this page:
  // turning on waits for the permission prompt, and the page's own stored switches can change in the meantime.
  const [switchedOnAt, setSwitchedOnAt] = useState<string | null>(null);
  // What the answer needs to know when it arrives, which can be many renders after the tap that asked:
  // the stored time the page then holds, and whether What to send was submitted since the request went out.
  const latest = useRef({ savedAt, savedSinceAsked: false });
  useEffect(() => { latest.current.savedAt = savedAt; }, [savedAt]);

  function switchedOn(at: string) {
    if (ticksFirstDeviceKinds(latest.current.savedAt, at, latest.current.savedSinceAsked)) {
      for (const name of FIRST_DEVICE_SWITCHES) {
        const input = wrapper.current?.querySelector<HTMLInputElement>(`input[type="checkbox"][name="${name}"]`);
        // The default too: the form goes back to its defaults after a save, and they are stale until the refresh shows.
        if (input) { input.checked = true; input.defaultChecked = true; }
      }
    }
    setSwitchedOnAt(at);
    // The wake started when the request went out, and the answer can take longer than it lasts (DEV-140).
    wakeAfterSubmit();
    router.refresh();
  }

  // The only form in here is What to send (the children); its submit event bubbles to this wrapper.
  return <div className="stack" ref={wrapper} onSubmit={() => { latest.current.savedSinceAsked = true; }}>
    <DeviceNotifications publicKey={publicKey} nothingSwitchedOn={nothingSwitchedOn(switches, savedAt, switchedOnAt)}
      onRegistering={() => { latest.current.savedSinceAsked = false; }} onSwitchedOn={switchedOn} />
    {children}
  </div>;
}
