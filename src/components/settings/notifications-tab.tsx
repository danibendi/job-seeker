"use client";

import { useRef } from "react";
import { useRouter } from "next/navigation";
import { DeviceNotifications } from "@/components/settings/device-notifications";
import { FIRST_DEVICE_SWITCHES } from "@/lib/notification-messages";

/**
 * The device card and the What to send card. When the first device switches
 * four kinds on, their checkboxes are ticked in the page at once and the page
 * is refreshed as well. Waiting for the refresh was not enough: a refresh
 * after an action is sometimes not shown (see useRefreshAfterAction in
 * linkedin-card-actions.tsx), and the switches then still read off, so a save
 * switched the four kinds off again unseen. Redrawing the form when the stored
 * values arrive could also wipe a switch toggled in the meantime.
 */
export function NotificationsTab({ publicKey, children }: { publicKey: string | null; switches: string; children: React.ReactNode }) {
  const router = useRouter();
  const wrapper = useRef<HTMLDivElement>(null);

  function switchedOn() {
    for (const name of FIRST_DEVICE_SWITCHES) {
      const input = wrapper.current?.querySelector<HTMLInputElement>(`input[type="checkbox"][name="${name}"]`);
      // The default too: the form goes back to its defaults after a save, and they are stale until the refresh shows.
      if (input) { input.checked = true; input.defaultChecked = true; }
    }
    router.refresh();
  }

  return <div className="stack" ref={wrapper}>
    <DeviceNotifications publicKey={publicKey} onSwitchedOn={switchedOn} />
    {children}
  </div>;
}
