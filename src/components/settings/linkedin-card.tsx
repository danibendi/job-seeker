import type { ReactNode } from "react";
import { CircleCheck, ExternalLink, LoaderCircle, LogIn, TimerOff, Unplug } from "lucide-react";
import { TaskRefresh } from "@/components/task-refresh";
import { LinkedinCancelButton, LinkedinCardAnchor, LinkedinCardReveal, LinkedinStartButton } from "@/components/settings/linkedin-card-actions";
import { formatRelativePastTime } from "@/lib/assistant-status";
import { formatShortDate } from "@/lib/format";
import type { LinkedinCard } from "@/lib/linkedin-connection";

type View = { tone: string; icon: ReactNode; spin?: boolean; title: string; meta: string; foot: ReactNode; note?: string };

/** Why the last sign-in ended without a connection, when it failed. */
function failedNote(state: { attemptFailed: boolean; stoppedAfterOpening?: boolean; signInPageNotShown?: boolean }, label: string) {
  if (!state.attemptFailed) return undefined;
  // Trying again would meet the same page: only the operator can clear it.
  if (state.signInPageNotShown) {
    return `LinkedIn showed another page instead of its sign-in page, so nothing was saved. Trying again will show the same page. Ask the person who set up ${label} to reset its LinkedIn browser first.`;
  }
  return state.stoppedAfterOpening
    ? `The sign-in stopped before ${label} could see your account. Nothing was saved. Try again.`
    : `${label} couldn’t open the sign-in. Try again.`;
}

/** A sign-in that failed while its worker is still writing why: no advice and no button until it has. */
function finishing(label: string) {
  return { meta: `The last sign-in didn’t connect. ${label} is finishing it, and this updates in a few seconds.`, foot: null };
}

/**
 * Said before she taps: the live view shows no address bar (it has no tabs to
 * close LinkedIn's by mistake), so the card says where the page opens and what
 * it shows.
 */
function linkNote(liveUrl: string, label: string) {
  let host = "the browser provider’s site";
  try { host = new URL(liveUrl).hostname; } catch { /* the link was checked when it was stored */ }
  return `The link opens LinkedIn’s own sign-in page in a browser ${label} runs for you, at ${host}, with no address bar. Don’t share the link: anyone who has it can use that browser.`;
}

/**
 * How long the sign-in link stays open, counted from now. A clock time would be
 * in the installation's timezone, which is not the phone's while she travels.
 */
export function signinTimeLeft(expiresAt: Date, now: Date) {
  const minutes = Math.ceil((expiresAt.getTime() - now.getTime()) / 60_000);
  return minutes <= 1 ? "Less than a minute left" : `${minutes} minutes left`;
}

/**
 * Settings → Search, below What to look for: connect LinkedIn from the phone.
 * The sign-in link is rendered only here, only while its session is open.
 */
export function LinkedinCardView({ card, timeZone, now = new Date() }: { card: LinkedinCard; timeZone: string; now?: Date }) {
  const { state, assistantLabel: label } = card;
  // A button waits on "Starting…" or "Cancelling…" for the card to change (usePendingUntilCardChanges). When the change keeps the
  // same button in place (a sign-in that fails before "opening" is shown, another sign-in started elsewhere), a new key gives a fresh one.
  const startKey = `${state.kind}:${"attemptFailed" in state && state.attemptFailed ? "failed" : ""}`;
  // When trying again would only meet the same page, the note to the operator leads and the button steps back.
  const startClass = "signInPageNotShown" in state && state.signInPageNotShown ? "btn-ghost btn-sm" : "btn-primary";
  const view: View = (() => {
    switch (state.kind) {
      case "opening":
        return { tone: "st-brand", spin: true, icon: <LoaderCircle aria-hidden />, title: `${label} is opening the sign-in`,
          meta: `Usually within a minute. If ${label} is running a search, the sign-in opens after it.`, foot: <LinkedinCancelButton key={state.taskId} taskId={state.taskId} /> };
      case "ready":
        // The worker saw LinkedIn signed in but cannot read the account while the
        // sign-in page is open on the phone: once it is closed, the browser is
        // desktop-sized again and the next look reads the name.
        if (state.accountUnconfirmed) {
          return { tone: "st-brand", spin: true, icon: <LoaderCircle aria-hidden />, title: "Close the LinkedIn sign-in to finish",
            meta: `You look signed in, but ${label} can’t see which account while the sign-in is open. Close that browser tab and come back here: ${label} checks again within a few seconds. ${signinTimeLeft(state.expiresAt, now)}.`,
            foot: <>
              <a className="btn btn-ghost" href={state.liveUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Open LinkedIn sign-in<ExternalLink aria-hidden /><span className="sr-only"> (opens a new tab)</span></a>
              <LinkedinCancelButton key={state.taskId} taskId={state.taskId} />
            </>,
            note: linkNote(state.liveUrl, label) };
        }
        return { tone: "st-brand", spin: true, icon: <LoaderCircle aria-hidden />, title: "Waiting for you to sign in",
          meta: `${signinTimeLeft(state.expiresAt, now)} to sign in. Then come back here: ${label} notices when you’re signed in.`,
          foot: <>
            <a className="btn btn-primary" href={state.liveUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Open LinkedIn sign-in<ExternalLink aria-hidden /><span className="sr-only"> (opens a new tab)</span></a>
            <LinkedinCancelButton key={state.taskId} taskId={state.taskId} />
          </>,
          note: linkNote(state.liveUrl, label) };
      case "connected":
        return { tone: "st-good", icon: <CircleCheck aria-hidden />, title: `Connected as ${state.accountName}`,
          meta: state.lastReadAt ? `Last searched ${formatRelativePastTime(state.lastReadAt, now, timeZone)}` : "Searches read LinkedIn from the next one.",
          foot: <LinkedinStartButton key={startKey} label="Sign in again" className="btn-ghost btn-sm" /> };
      case "signed_out":
        return { tone: "st-warn", icon: <LogIn aria-hidden />, title: state.signedOutAt ? `Signed out on ${formatShortDate(state.signedOutAt, timeZone)}` : "Signed out",
          ...(state.settling ? finishing(label) : {
            meta: "Searches skip LinkedIn until you sign in again.", foot: <LinkedinStartButton key={startKey} label="Sign in again" className={startClass} />,
            note: failedNote(state, label) }) };
      case "window_closed":
        // The worker is still stopping the browser and may yet report a sign-in made in time.
        if (state.settling) {
          return { tone: "st-neutral", icon: <TimerOff aria-hidden />, title: "Sign-in window closed",
            meta: `The link has closed. ${label} is closing the browser and checking whether you finished signing in.`,
            foot: null };
        }
        if (state.accountUnconfirmed) {
          return { tone: "st-neutral", icon: <TimerOff aria-hidden />, title: "Sign-in not finished",
            meta: `You signed in, but the link closed before ${label} could see which account. Nothing was saved. Try again, and close the LinkedIn sign-in tab as soon as you’re signed in.`,
            foot: <LinkedinStartButton key={startKey} label="Try again" className="btn-primary" /> };
        }
        return { tone: "st-neutral", icon: <TimerOff aria-hidden />, title: "Sign-in timed out",
          meta: "The link closed before you finished signing in. Nothing was saved.",
          foot: <LinkedinStartButton key={startKey} label="Try again" className="btn-primary" /> };
      default:
        return { tone: "st-neutral", icon: <Unplug aria-hidden />, title: "Not connected",
          ...(state.settling ? finishing(label) : {
            meta: "Searches skip LinkedIn until you connect.",
            foot: <LinkedinStartButton key={startKey} label="Connect LinkedIn" className={startClass} />,
            note: failedNote(state, label) }) };
    }
  })();
  const settling = "settling" in state && state.settling === true;
  return <section className="card card-pad settings-card li-card" id="linkedin" aria-labelledby="linkedin-heading">
    <TaskRefresh active={state.kind === "opening" || state.kind === "ready" || settling} intervalMs={4_000} />
    <LinkedinCardAnchor />
    <LinkedinCardReveal state={settling ? `${state.kind}:settling` : state.kind} />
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
