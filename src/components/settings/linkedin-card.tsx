import type { ReactNode } from "react";
import { CircleCheck, ExternalLink, LoaderCircle, LogIn, TimerOff, Unplug } from "lucide-react";
import { TaskRefresh } from "@/components/task-refresh";
import { LinkedinCancelButton, LinkedinCardAnchor, LinkedinCardReveal, LinkedinStartButton } from "@/components/settings/linkedin-card-actions";
import { formatRelativePastTime } from "@/lib/assistant-status";
import { formatShortDate, formatTime } from "@/lib/format";
import type { LinkedinCard } from "@/lib/linkedin-connection";

type View = { tone: string; icon: ReactNode; spin?: boolean; title: string; meta: string; foot: ReactNode; note?: string };

/**
 * Settings → Search, below What to look for: connect LinkedIn from the phone.
 * The sign-in link is rendered only here, only while its session is open.
 */
export function LinkedinCardView({ card, timeZone, now = new Date() }: { card: LinkedinCard; timeZone: string; now?: Date }) {
  const { state, assistantLabel: label } = card;
  // A button waits on "Starting…" or "Cancelling…" for the card to change (usePendingUntilCardChanges). When the change keeps the
  // same button in place (a sign-in that fails before "opening" is shown, another sign-in started elsewhere), a new key gives a fresh one.
  const startKey = `${state.kind}:${"attemptFailed" in state && state.attemptFailed ? "failed" : ""}`;
  const view: View = (() => {
    switch (state.kind) {
      case "opening":
        return { tone: "st-brand", spin: true, icon: <LoaderCircle aria-hidden />, title: `${label} is opening the sign-in`,
          meta: `Usually within a minute. If ${label} is running a search, the sign-in opens after it.`, foot: <LinkedinCancelButton key={state.taskId} taskId={state.taskId} /> };
      case "ready":
        return { tone: "st-brand", spin: true, icon: <LoaderCircle aria-hidden />, title: "Waiting for you to sign in",
          meta: `Sign in before ${formatTime(state.expiresAt, timeZone)}, then come back here. ${label} notices when you’re signed in.`,
          foot: <>
            <a className="btn btn-primary" href={state.liveUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Open LinkedIn sign-in<ExternalLink aria-hidden /><span className="sr-only"> (opens a new tab)</span></a>
            <LinkedinCancelButton key={state.taskId} taskId={state.taskId} />
          </>,
          note: "Don’t share the link: anyone who has it can use that browser." };
      case "connected":
        return { tone: "st-good", icon: <CircleCheck aria-hidden />, title: `Connected as ${state.accountName}`,
          meta: state.lastReadAt ? `Last searched ${formatRelativePastTime(state.lastReadAt, now, timeZone)}` : "Searches read LinkedIn from the next one.",
          foot: <LinkedinStartButton key={startKey} label="Sign in again" className="btn-ghost btn-sm" /> };
      case "signed_out":
        return { tone: "st-warn", icon: <LogIn aria-hidden />, title: state.signedOutAt ? `Signed out on ${formatShortDate(state.signedOutAt, timeZone)}` : "Signed out",
          meta: "Searches skip LinkedIn until you sign in again.", foot: <LinkedinStartButton key={startKey} label="Sign in again" className="btn-primary" />,
          note: state.attemptFailed ? `${label} couldn’t open the sign-in. Try again.` : undefined };
      case "window_closed":
        // The worker is still stopping the browser and may yet report a sign-in made in time.
        if (state.settling) {
          return { tone: "st-neutral", icon: <TimerOff aria-hidden />, title: "Sign-in window closed",
            meta: `The link closed at ${formatTime(state.closedAt, timeZone)}. ${label} is closing the browser and checking whether you finished signing in.`,
            foot: null };
        }
        return { tone: "st-neutral", icon: <TimerOff aria-hidden />, title: "Sign-in timed out",
          meta: `The link closed at ${formatTime(state.closedAt, timeZone)} before you finished signing in. Nothing was saved.`,
          foot: <LinkedinStartButton key={startKey} label="Try again" className="btn-primary" /> };
      default:
        return { tone: "st-neutral", icon: <Unplug aria-hidden />, title: "Not connected", meta: "Searches skip LinkedIn until you connect.",
          foot: <LinkedinStartButton key={startKey} label="Connect LinkedIn" className="btn-primary" />,
          note: state.attemptFailed ? `${label} couldn’t open the sign-in. Try again.` : undefined };
    }
  })();
  return <section className="card card-pad settings-card li-card" id="linkedin" aria-labelledby="linkedin-heading">
    <TaskRefresh active={state.kind === "opening" || state.kind === "ready" || (state.kind === "window_closed" && state.settling === true)} intervalMs={4_000} />
    <LinkedinCardAnchor />
    <LinkedinCardReveal state={state.kind === "window_closed" && state.settling ? "window_closed:settling" : state.kind} />
    <h2 id="linkedin-heading">LinkedIn</h2>
    <div aria-live="polite"><div className="li-body" data-kind={state.kind}>
      <div className="li-status">
        <span className={`menu-icon ${view.tone}${view.spin ? " spin" : ""}`}>{view.icon}</span>
        <span className="li-text"><span className="title">{view.title}</span><span className="meta">{view.meta}</span></span>
      </div>
      {view.foot && <div className="settings-foot">{view.foot}</div>}
      {view.note && <p className="small muted">{view.note}</p>}
    </div></div>
  </section>;
}
