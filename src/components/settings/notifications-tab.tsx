"use client";

import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { DeviceNotifications } from "@/components/settings/device-notifications";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { updateNotificationPreferences } from "@/lib/actions";
import type { StoredPreferences } from "@/lib/notification-actions";
import { ALL_NOTIFICATION_SWITCHES } from "@/lib/notification-messages";
import { wakeAfterSubmit } from "@/lib/router-wake";

const SWITCH_LABELS: Record<(typeof ALL_NOTIFICATION_SWITCHES)[number], string> = {
  highFitJobs: "New high-fit roles",
  dailySummary: "Search summary after each run",
  weeklyDigest: "Weekly digest",
  tailoringReady: "CV suggestions ready",
  requestAnswered: "Assistant answered a question",
  interviewReminders: "Interview reminders",
  followUpsDue: "Follow-ups due",
  watchlistFindings: "Watchlist findings",
  automationFailures: "Automation hit a problem",
};
const REMINDER_HOURS = [1, 2, 3, 6, 12, 24, 48];

/** The fields of the What to send form, by the names its save reads: the nine switches, the score and the reminder hours. */
export const FORM_FIELDS: readonly string[] = [...ALL_NOTIFICATION_SWITCHES, "minimumFitScore", "interviewReminderHours"];

/** The newer of two reports of what is stored. They can arrive out of order (a slow refresh after a quick one), and an older one never replaces a newer one. */
export function newerStored(known: StoredPreferences, report: StoredPreferences): StoredPreferences {
  return report.savedAt > known.savedAt ? report : known;
}

/** No kind is stored as on, so a device set to everything gets nothing. */
export function nothingSwitchedOn(stored: StoredPreferences) {
  return !stored.switches.includes("1");
}

/** A field as a report holds it, in the text the form uses: "on" or "" for a switch, digits for the score and the hours. */
export function storedValue(stored: StoredPreferences, name: string): string {
  const index = FORM_FIELDS.indexOf(name);
  if (index === -1) return "";
  if (index < ALL_NOTIFICATION_SWITCHES.length) return stored.switches[index] === "1" ? "on" : "";
  return String(name === "minimumFitScore" ? stored.minimumFitScore : stored.interviewReminderHours);
}

/**
 * What the What to send form holds: the newest report of the store it has heard, the fields she
 * changed herself that no save of hers has stored yet, as she set them, and which of those the save
 * on its way carries.
 *
 * Every field shows its stored value, except one that is hers. A report never takes a field of hers,
 * and never makes it stop being hers, whatever it holds and in whatever order reports arrive: only
 * the answer to a save of hers that carried the change does that (see `saved`). So the form shows
 * the store plus exactly the changes she has not saved, and a save writes nothing she cannot see.
 */
export type Held = { stored: StoredPreferences; hers: Readonly<Record<string, string>>; sending: readonly string[] };

export function shownValue(held: Held, name: string): string {
  return held.hers[name] ?? storedValue(held.stored, name);
}

/**
 * A report of the store reaches the form: the page's own data, the answer to switching the first
 * device on, or the answer to her save. The form keeps it when it is newer than the one it has.
 */
export function heard(held: Held, report: StoredPreferences): Held {
  const stored = newerStored(held.stored, report);
  return stored === held.stored ? held : { ...held, stored };
}

/** She changed a field herself. A change made while a save is on its way is not part of that save. */
export function changed(held: Held, name: string, value: string): Held {
  if (!FORM_FIELDS.includes(name)) return held;
  return { stored: held.stored, hers: { ...held.hers, [name]: value }, sending: held.sending.filter((sent) => sent !== name) };
}

/** She submitted the form: the save on its way carries every field of hers as it is now. */
export function submitted(held: Held): Held {
  return { ...held, sending: Object.keys(held.hers) };
}

/**
 * Her save went through, and `report` is what the server stored. The fields of hers that it carried
 * are stored now, so they follow the store again; one she changed after submitting stays hers.
 */
export function saved(held: Held, report: StoredPreferences): Held {
  const hers = Object.fromEntries(Object.entries(held.hers).filter(([name]) => !held.sending.includes(name)));
  return { stored: newerStored(held.stored, report), hers, sending: [] };
}

/** Her save failed: nothing was stored, so every field of hers stays hers. */
export function failed(held: Held): Held {
  return { ...held, sending: [] };
}

/**
 * The device card and the What to send card.
 *
 * The form's fields are drawn from `held`, and nothing else writes them. It saves from a submit
 * handler, not a form action: React resets a form's fields when its action ends, also after a save
 * that failed, which would drop her changes before the retry. The answers to her save and to
 * switching the first device on are used as well as the page data that follows them, because a
 * refresh can fail or show late, and the form would then show switches the store no longer holds.
 */
export function NotificationsTab({ publicKey, stored }: { publicKey: string | null; stored: StoredPreferences }) {
  const router = useRouter();
  const saving = useRef(false);
  const [state, setState] = useState<Held>({ stored, hers: {}, sending: [] });
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);

  // The page's own data is a report like the others.
  const held = heard(state, stored);
  if (held !== state) setState(held);

  useLayoutEffect(() => {
    // From here the submit handler runs; before, the browser would submit the form itself, so Save waits for this.
    // The render this starts also puts back a field the browser changed before this script ran (an early tap, or a
    // value it kept from before a reload, which can be older than the store): React leaves such a field as it finds
    // it, and a loaded page shows the store. It happens before the browser handles another event.
    setReady(true);
  }, []);

  const value = (name: string) => shownValue(held, name);
  const change = (name: string, to: string) => setState((before) => changed(before, name, to));

  function switchedOn(report: StoredPreferences) {
    setState((before) => heard(before, report));
    // The wake started when the request went out, and the answer can take longer than it lasts (DEV-140).
    wakeAfterSubmit();
    router.refresh();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving.current) return;
    const fields = new FormData(event.currentTarget);
    saving.current = true;
    setState(submitted);
    setPending(true);
    setMessage(null);
    try {
      const report = await updateNotificationPreferences(fields);
      setState((before) => saved(before, report));
      setMessage({ text: "Saved", bad: false });
      // The submission's own wake lasts 30 seconds and a slow save can answer later, so the refresh starts it again (DEV-140).
      wakeAfterSubmit();
      router.refresh();
    } catch (cause) {
      setState(failed);
      setMessage({ text: cause instanceof Error ? cause.message : "That did not save. Please retry.", bad: true });
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  // `post` keeps the fields out of the address if the browser ever submits the form itself.
  return <div className="stack">
    <DeviceNotifications publicKey={publicKey} nothingSwitchedOn={nothingSwitchedOn(held.stored)} onSwitchedOn={switchedOn} />
    <form className="card card-pad settings-card" method="post" onChange={() => setMessage(null)} onSubmit={save}>
      <h2>What to send</h2>
      <div>{ALL_NOTIFICATION_SWITCHES.map((name) => <label className="switch-row" key={name}><span className="switch-text">{SWITCH_LABELS[name]}</span><span className="switch"><input type="checkbox" name={name} checked={value(name) === "on"} onChange={(event) => change(name, event.target.checked ? "on" : "")} /><span /></span></label>)}</div>
      <div className="field-grid">
        <div><label className="label" htmlFor="notify-min">High-fit means a score of at least</label><Input id="notify-min" type="number" name="minimumFitScore" min={0} max={100} inputMode="numeric" value={value("minimumFitScore")} onChange={(event) => change("minimumFitScore", event.target.value)} required /></div>
        <div><label className="label" htmlFor="remind">Remind me before an interview</label><Select id="remind" name="interviewReminderHours" value={value("interviewReminderHours")} onChange={(event) => change("interviewReminderHours", event.target.value)}>{REMINDER_HOURS.map((hours) => <option value={hours} key={hours}>{hours === 1 ? "1 hour" : hours < 24 ? `${hours} hours` : hours === 24 ? "1 day" : "2 days"} before</option>)}</Select></div>
      </div>
      <div className="settings-foot">
        <Button className="btn-primary" type="submit" disabled={!ready || pending} aria-disabled={!ready || pending}>{pending ? "Saving…" : "Save"}</Button>
        <span role="status" className={`status ${message?.bad ? "bad" : ""}`}>{message?.text ?? ""}</span>
      </div>
    </form>
  </div>;
}
