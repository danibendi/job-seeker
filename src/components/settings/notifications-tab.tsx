"use client";

import { Fragment, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { DeviceNotifications } from "@/components/settings/device-notifications";
import { ALL_NOTIFICATION_SWITCHES, FIRST_DEVICE_SWITCHES } from "@/lib/notification-messages";

const SWITCHED_ON_FOR_FIRST_DEVICE = ALL_NOTIFICATION_SWITCHES.map((key) => (FIRST_DEVICE_SWITCHES as readonly string[]).includes(key) ? "1" : "0").join("");

/**
 * The device card and the What to send card. When the first device switches
 * four kinds on, the switches are redrawn once the stored values arrive; an
 * ordinary save keeps the form, and its confirmation, as it is.
 */
export function NotificationsTab({ publicKey, switches, children }: { publicKey: string | null; switches: string; children: React.ReactNode }) {
  const router = useRouter();
  const [version, setVersion] = useState(0);
  const [awaiting, setAwaiting] = useState(false);

  useEffect(() => {
    if (!awaiting || switches !== SWITCHED_ON_FOR_FIRST_DEVICE) return;
    setAwaiting(false);
    setVersion((current) => current + 1);
  }, [awaiting, switches]);

  return <div className="stack">
    <DeviceNotifications publicKey={publicKey} onSwitchedOn={() => { setAwaiting(true); router.refresh(); }} />
    <Fragment key={version}>{children}</Fragment>
  </div>;
}
