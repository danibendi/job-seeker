"use client";

import { useCallback, useEffect, useState } from "react";
import { Bell, BellOff, Share, Smartphone, SquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getPushDeviceState, registerPushDevice, removePushDevice, sendTestPush, setPushDeviceScope } from "@/lib/notification-actions";
import { wakeAfterSubmit } from "@/lib/router-wake";

type Scope = "all" | "problems";
type State =
  | { kind: "checking" }
  | { kind: "not-set-up" }
  | { kind: "unsupported" }
  | { kind: "ios" }
  | { kind: "blocked" }
  | { kind: "off" }
  | { kind: "on"; endpoint: string; scope: Scope };

const SCOPES: { id: Scope; label: string }[] = [
  { id: "all", label: "Everything switched on below" },
  { id: "problems", label: "Only automation problems" },
];

function keyBytes(value: string) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

function sameKey(current: ArrayBuffer | null, expected: Uint8Array) {
  if (!current) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === expected.length && bytes.every((byte, index) => byte === expected[index]);
}

function isIos() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function canPush() {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

async function serviceWorker() {
  await navigator.serviceWorker.register("/sw.js");
  return navigator.serviceWorker.ready;
}

/** A device on "Everything switched on below" gets nothing while no switch is on; one on problems only gets problems whatever the switches say. */
export function deviceOnMeta(scope: Scope, nothingSwitchedOn: boolean) {
  return scope === "all" && nothingSwitchedOn ? "On · nothing switched on below" : "On";
}

/** `onRegistering` is called as the request to register this device goes out, `onSwitchedOn` when its answer says the first device switched four kinds on. */
export function DeviceNotifications({ publicKey, nothingSwitchedOn = false, onRegistering, onSwitchedOn }: { publicKey: string | null; nothingSwitchedOn?: boolean; onRegistering?: () => void; onSwitchedOn?: (at: string) => void }) {
  const [state, setState] = useState<State>({ kind: "checking" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);

  const check = useCallback(async () => {
    if (!publicKey) return setState({ kind: "not-set-up" });
    if (isIos() && !isStandalone()) return setState({ kind: "ios" });
    if (!canPush()) return setState({ kind: "unsupported" });
    if (Notification.permission === "denied") return setState({ kind: "blocked" });
    try {
      const subscription = await (await serviceWorker()).pushManager.getSubscription();
      if (!subscription || Notification.permission !== "granted") return setState({ kind: "off" });
      // Only reads, and runs when the card appears rather than on a tap: its answer carries no page update, so it starts no wake (DEV-140).
      const device = await getPushDeviceState(subscription.endpoint);
      setState(device.ok && device.registered ? { kind: "on", endpoint: subscription.endpoint, scope: device.scope === "problems" ? "problems" : "all" } : { kind: "off" });
    } catch {
      setState({ kind: "off" });
    }
  }, [publicKey]);

  useEffect(() => {
    void check();
    // Coming back from the phone's settings may have changed the permission.
    const onVisible = () => { if (document.visibilityState === "visible") void check(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [check]);

  async function turnOn() {
    if (!publicKey) return;
    setBusy(true);
    setMessage(null);
    try {
      // iPhone asks only in direct response to a tap, so this comes first.
      const permission = await Notification.requestPermission();
      if (permission === "denied") return setState({ kind: "blocked" });
      if (permission !== "granted") return;
      const registration = await serviceWorker();
      const key = keyBytes(publicKey);
      let subscription = await registration.pushManager.getSubscription();
      if (subscription && !sameKey(subscription.options.applicationServerKey, key)) {
        await subscription.unsubscribe();
        subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const json = subscription.toJSON();
      // The first device switches four kinds on and the page is refreshed to show them. A tap raises no submit event,
      // so start the wake that lets that update land (DEV-140); here, not at the tap, because the permission prompt can wait long.
      wakeAfterSubmit();
      onRegistering?.();
      const result = await registerPushDevice({ endpoint: subscription.endpoint, p256dh: json.keys?.p256dh ?? "", auth: json.keys?.auth ?? "" });
      if (!result.ok) return setMessage({ text: result.error, bad: true });
      setState({ kind: "on", endpoint: subscription.endpoint, scope: result.scope === "problems" ? "problems" : "all" });
      if (result.switchedOnAt) onSwitchedOn?.(result.switchedOnAt);
    } catch {
      setMessage({ text: "Notifications could not be turned on. Try again.", bad: true });
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    if (state.kind !== "on") return;
    setBusy(true);
    setMessage(null);
    try {
      wakeAfterSubmit();
      const result = await removePushDevice(state.endpoint);
      if (!result.ok) return setMessage({ text: result.error, bad: true });
      const subscription = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
      await subscription?.unsubscribe().catch(() => undefined);
      setState({ kind: "off" });
    } catch {
      setMessage({ text: "Notifications could not be turned off. Try again.", bad: true });
    } finally {
      setBusy(false);
    }
  }

  async function choose(scope: Scope) {
    if (state.kind !== "on" || scope === state.scope) return;
    const previous = state.scope;
    setState({ ...state, scope });
    setMessage(null);
    wakeAfterSubmit();
    const result = await setPushDeviceScope(state.endpoint, scope).catch(() => null);
    if (!result?.ok) {
      setState({ ...state, scope: previous });
      setMessage({ text: result?.error ?? "That choice did not save. Try again.", bad: true });
    }
  }

  async function test() {
    if (state.kind !== "on") return;
    setBusy(true);
    setMessage(null);
    try {
      wakeAfterSubmit();
      const result = await sendTestPush(state.endpoint);
      if (result.ok) return setMessage({ text: "Test sent", bad: false });
      if (result.gone) setState({ kind: "off" });
      setMessage({ text: result.error, bad: true });
    } catch {
      setMessage({ text: "The test didn’t send. Try again in a minute.", bad: true });
    } finally {
      setBusy(false);
    }
  }

  const on = state.kind === "on";
  const meta = state.kind === "on" ? deviceOnMeta(state.scope, nothingSwitchedOn) : {
    checking: "Checking…",
    "not-set-up": "Notifications aren’t set up yet",
    unsupported: "This browser can’t show notifications",
    ios: "Notifications work only from the Home Screen app",
    blocked: "Blocked",
    off: "Off",
  }[state.kind];
  const Icon = on ? Bell : state.kind === "ios" ? Smartphone : BellOff;
  const tone = on ? "st-good" : state.kind === "blocked" ? "st-warn" : state.kind === "ios" ? "" : "st-neutral";

  return <section className="card dev-card" aria-label="This device">
    <div className="row dev-row">
      <span className={`menu-icon ${tone}`}><Icon aria-hidden /></span>
      <span style={{ minWidth: 0 }}><span className="title">This device</span><span className="meta">{meta}</span></span>
      {state.kind === "off" ? <Button className="btn-primary btn-sm" type="button" onClick={turnOn} disabled={busy}>{busy ? "Turning on…" : "Turn on"}</Button>
        : on ? <Button className="btn-ghost btn-sm" type="button" onClick={turnOff} disabled={busy}>Turn off</Button>
          : <span />}
    </div>
    {state.kind === "ios" && <div className="dev-body"><ol className="bullets dev-steps">
      <li className="bullet neutral"><span className="mark">1</span><span>Tap Share <Share className="inl" aria-hidden /></span></li>
      <li className="bullet neutral"><span className="mark">2</span><span>Tap Add to Home Screen <SquarePlus className="inl" aria-hidden /></span></li>
      <li className="bullet neutral"><span className="mark">3</span><span>Open Job Seeker from your Home Screen and come back here</span></li>
    </ol></div>}
    {state.kind === "blocked" && <div className="dev-body"><p className="small muted">Allow notifications for Job Seeker in your phone’s settings, then come back here.</p></div>}
    {on && <div className="dev-body">
      <fieldset className="dev-choice"><legend className="sr-only">What this device gets</legend>
        {SCOPES.map((option) => <label className="check" key={option.id}><input type="radio" name="device-scope" value={option.id} checked={state.scope === option.id} onChange={() => void choose(option.id)} /><span>{option.label}</span></label>)}
      </fieldset>
      <div className="settings-foot"><Button className="btn-secondary btn-sm" type="button" onClick={test} disabled={busy}>Send a test</Button><span role="status" className={`status ${message?.bad ? "bad" : ""}`}>{message?.text ?? ""}</span></div>
    </div>}
    {!on && message && <div className="dev-body"><p role="status" className="small" style={{ color: "var(--bad-ink)" }}>{message.text}</p></div>}
  </section>;
}
