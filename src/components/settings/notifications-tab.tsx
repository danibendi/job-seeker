"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { DeviceNotifications } from "@/components/settings/device-notifications";
import { FIRST_DEVICE_SWITCHES } from "@/lib/notification-messages";

/**
 * No kind is stored as on (`switches` holds "1" or "0" per switch, `savedAt` is when they were last
 * stored), and the first device has not switched four on since: `switchedOnAt` is the `savedAt` it
 * switched them on from, so it stops counting as soon as newer stored switches arrive, whatever they hold.
 */
export function nothingSwitchedOn(switches: string, savedAt: string, switchedOnAt: string | null) {
  return !switches.includes("1") && switchedOnAt !== savedAt;
}

/**
 * The device card and the What to send card. When the first device switches
 * four kinds on, their checkboxes are ticked in the page at once and the page
 * is refreshed as well. Waiting for the refresh was not enough: a refresh
 * after an action is sometimes not shown (see useRefreshAfterAction in
 * linkedin-card-actions.tsx), and the switches then still read off, so a save
 * switched the four kinds off again unseen. Redrawing the form when the stored
 * values arrive could also wipe a switch toggled in the meantime.
 */
export function NotificationsTab({ publicKey, switches, savedAt, children }: { publicKey: string | null; switches: string; savedAt: string; children: React.ReactNode }) {
  const router = useRouter();
  const wrapper = useRef<HTMLDivElement>(null);
  // When the stored switches dated from, at the moment the server switched four on: until newer ones arrive, those four count as on.
  // Their date, not their values: all off, saved after a refresh that was not shown, holds the same values as before.
  const [switchedOnAt, setSwitchedOnAt] = useState<string | null>(null);
  if (switchedOnAt !== null && switchedOnAt !== savedAt) setSwitchedOnAt(null);

  function switchedOn() {
    for (const name of FIRST_DEVICE_SWITCHES) {
      const input = wrapper.current?.querySelector<HTMLInputElement>(`input[type="checkbox"][name="${name}"]`);
      // The default too: the form goes back to its defaults after a save, and they are stale until the refresh shows.
      if (input) { input.checked = true; input.defaultChecked = true; }
    }
    setSwitchedOnAt(savedAt);
    router.refresh();
  }

  return <div className="stack" ref={wrapper}>
    <DeviceNotifications publicKey={publicKey} nothingSwitchedOn={nothingSwitchedOn(switches, savedAt, switchedOnAt)} onSwitchedOn={switchedOn} />
    {children}
  </div>;
}
