import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/actions", () => ({ controlAgentTask: vi.fn(), resumeWorker: vi.fn(), connectLinkedin: vi.fn(), cancelLinkedinConnect: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
// Whether the card keeps checking, shown in the markup.
vi.mock("@/components/task-refresh", () => ({ TaskRefresh: ({ active }: { active: boolean }) => React.createElement("i", { "data-refresh": String(active) }) }));
vi.mock("@/components/save-form", () => ({ SaveForm: ({ label }: { label?: string }) => React.createElement("button", null, label ?? "Save") }));
import { AgentTaskList } from "@/components/agent-task-list";
import { LinkedinCardView } from "@/components/settings/linkedin-card";
import { forgetLinkedinFragment, revealScrollDelta } from "@/components/settings/linkedin-card-actions";
import { buildTaskContextInstructions, linkedinStageFinished } from "@/lib/agent-task-context";
import type { AgentTaskRecord } from "@/lib/agent-tasks";
import {
  isAllowedSigninLink,
  linkedinCardShown,
  linkedinCardState,
  linkedinCatchUpLookbackSeconds,
  linkedinLookbackDays,
  linkedinSearchAdmission,
  linkedinSigninMode,
  linkedinSigninWindowSeconds,
  signinAccountUnconfirmed,
  signinPageNotShown,
  staleSigninOutcome,
  visibleSigninLink,
  type LinkedinConnectionRow,
  type SigninTaskRef,
  payloadForRetry,
  requestedSearchSources,
  signinCleanupDeadline,
  sourcelessSearchMessage,
  sourcelessSearchPayload,
} from "@/lib/linkedin-connection-state";
(globalThis as typeof globalThis & { React: typeof React }).React = React;

const now = new Date("2026-12-02T12:00:00Z");
const minutes = (value: number) => new Date(now.getTime() + value * 60_000);
const LINK = "https://live.browser-use.com/?fit=1#session=fictional-token";
const row = (patch: Partial<LinkedinConnectionRow> = {}): LinkedinConnectionRow => ({
  status: "not_connected", accountName: null, signedOutAt: null, signinTaskId: null, signinLiveUrl: null,
  signinReadyAt: null, signinExpiresAt: null, signinOutcome: null, signinEndedAt: null, ...patch,
});
const TASK = "11111111-1111-4111-8111-111111111111";
const running: SigninTaskRef = { id: TASK, status: "running", leaseExpiresAt: minutes(2) };

describe("LinkedIn sign-in window and link", () => {
  it("is 30 minutes unless an operator shortens it for a test", () => {
    expect(linkedinSigninWindowSeconds(undefined)).toBe(1_800);
    expect(linkedinSigninWindowSeconds("2")).toBe(120);
    expect(() => linkedinSigninWindowSeconds("45")).toThrow();
    expect(() => linkedinSigninWindowSeconds("0.5")).toThrow();
  });

  it("accepts only the provider's HTTPS live view", () => {
    expect(isAllowedSigninLink(LINK)).toBe(true);
    expect(isAllowedSigninLink("http://live.browser-use.com/?fit=1")).toBe(false);
    expect(isAllowedSigninLink("https://example.com/live")).toBe(false);
    expect(isAllowedSigninLink("https://user:pass@live.browser-use.com/")).toBe(false);
    expect(isAllowedSigninLink("https://live.browser-use.com:8443/?fit=1")).toBe(false);
  });

  it("shows the link only while its worker holds a live lease and the window is open", () => {
    const ready = row({ signinTaskId: TASK, signinLiveUrl: LINK, signinReadyAt: minutes(-1), signinExpiresAt: minutes(29) });
    expect(visibleSigninLink(ready, running, now)?.liveUrl).toBe(LINK);
    expect(visibleSigninLink(ready, { ...running, leaseExpiresAt: minutes(-1) }, now)).toBeNull();
    expect(visibleSigninLink({ ...ready, signinExpiresAt: minutes(-1) }, running, now)).toBeNull();
    expect(visibleSigninLink(ready, { ...running, status: "cancelled" }, now)).toBeNull();
    expect(visibleSigninLink({ ...ready, signinOutcome: "connected" }, running, now)).toBeNull();
    expect(visibleSigninLink({ ...ready, signinTaskId: "another" }, running, now)).toBeNull();
  });
});

describe("LinkedIn card state", () => {
  const state = (connection: LinkedinConnectionRow | null, task: SigninTaskRef | null = null, lastReadAt: Date | null = null) =>
    linkedinCardState({ row: connection, task, lastReadAt, now });

  it("covers every screen", () => {
    expect(state(null)).toEqual({ kind: "not_connected", attemptFailed: false });
    expect(state(row({ signinTaskId: TASK, signinExpiresAt: minutes(30) }), { ...running, status: "queued", leaseExpiresAt: null })).toEqual({ kind: "opening", taskId: TASK });
    expect(state(row({ signinTaskId: TASK, signinLiveUrl: LINK, signinReadyAt: now, signinExpiresAt: minutes(30) }), running)).toMatchObject({ kind: "ready", liveUrl: LINK });
    expect(state(row({ status: "connected", accountName: "Alex Morgan", signinConnection: "zz" }), null, minutes(-60))).toMatchObject({ kind: "connected", accountName: "Alex Morgan" });
    expect(state(row({ status: "signed_out", accountName: "Alex Morgan", signedOutAt: minutes(-60) }))).toMatchObject({ kind: "signed_out" });
    // Connected by a sign-in from before readings were paced: nothing says which connection it used, so she is asked to sign in again.
    expect(state(row({ status: "connected", accountName: "Alex Morgan", signinConnection: null }))).toEqual({ kind: "signed_out", signedOutAt: null, attemptFailed: false });
    expect(state(row({ status: "connected", accountName: "Alex Morgan" }))).toMatchObject({ kind: "signed_out" });
    expect(state(row({ signinTaskId: TASK, signinOutcome: "expired", signinExpiresAt: minutes(-5) }))).toMatchObject({ kind: "window_closed" });
    expect(state(row({ signinTaskId: TASK, signinOutcome: "failed" }))).toEqual({ kind: "not_connected", attemptFailed: true });
    // Failed after its link was shown: it was open, then stopped.
    expect(state(row({ signinTaskId: TASK, signinOutcome: "failed", signinReadyAt: minutes(-23) })))
      .toEqual({ kind: "not_connected", attemptFailed: true, stoppedAfterOpening: true });
  });

  it("points to the operator when LinkedIn did not show its sign-in page after a stop", () => {
    // The worker's checkpoint when the page after removing the session was not LinkedIn's sign-in page.
    expect(signinPageNotShown({ linkedin_signin_page: "sign_in_page_not_shown" })).toBe(true);
    for (const checkpoint of [{}, null, { linkedin_signin_page: "signed_in_unconfirmed" }, { linkedin_signin_page: "something else" }]) {
      expect(signinPageNotShown(checkpoint)).toBe(false);
    }
    const failed = { id: TASK, status: "failed", leaseExpiresAt: null, signInPageNotShown: true };
    const signedOut = row({ status: "signed_out", accountName: "Alex Morgan", signedOutAt: minutes(-60), signinTaskId: TASK, signinOutcome: "failed" });
    expect(state(signedOut, failed)).toEqual({ kind: "signed_out", signedOutAt: minutes(-60), attemptFailed: true, signInPageNotShown: true });
    // Only the connection's own last sign-in counts, and only when it failed.
    expect(state(signedOut, { ...failed, id: "22222222-2222-4222-8222-222222222222" })).not.toHaveProperty("signInPageNotShown");
    expect(state({ ...signedOut, signinOutcome: "expired" }, failed)).not.toHaveProperty("signInPageNotShown");
    expect(state(signedOut, { ...failed, signInPageNotShown: false })).toEqual({ kind: "signed_out", signedOutAt: minutes(-60), attemptFailed: true });
  });

  it("waits for the reason while the worker that failed the sign-in still holds its task", () => {
    // The worker has said the sign-in failed; the task's end, with the reason, follows (30 December 2026 review).
    const failedRow = row({ signinTaskId: TASK, signinOutcome: "failed" });
    expect(state(failedRow, running)).toEqual({ kind: "not_connected", attemptFailed: true, settling: true });
    const signedOut = row({ status: "signed_out", accountName: "Alex Morgan", signedOutAt: minutes(-60), signinTaskId: TASK, signinOutcome: "failed" });
    expect(state(signedOut, running)).toEqual({ kind: "signed_out", signedOutAt: minutes(-60), attemptFailed: true, settling: true });
    // Its lease ran out, its task ended without a reason, or it is another task: the plain note.
    expect(state(failedRow, { ...running, leaseExpiresAt: minutes(-1) })).toEqual({ kind: "not_connected", attemptFailed: true });
    expect(state(failedRow, { ...running, status: "failed", leaseExpiresAt: null })).toEqual({ kind: "not_connected", attemptFailed: true });
    expect(state(failedRow, { ...running, id: "22222222-2222-4222-8222-222222222222" })).toEqual({ kind: "not_connected", attemptFailed: true });
    // A reason already known is shown at once.
    expect(state({ ...failedRow, signinReadyAt: minutes(-23) }, running)).toEqual({ kind: "not_connected", attemptFailed: true, stoppedAfterOpening: true });
    expect(state(failedRow, { ...running, signInPageNotShown: true })).toEqual({ kind: "not_connected", attemptFailed: true, signInPageNotShown: true });
    // Nothing failed: nothing to wait for.
    expect(state(row({ signinTaskId: TASK, signinOutcome: "cancelled" }), running)).toEqual({ kind: "not_connected", attemptFailed: false });
  });

  it("asks her to close the LinkedIn page when the worker could not read the account", () => {
    // The worker's checkpoint after every desktop check came back unread.
    expect(signinAccountUnconfirmed({ linkedin_signin_page: "signed_in_unconfirmed" })).toBe(true);
    for (const checkpoint of [{}, null, { linkedin_signin_page: "something else" }, { linkedin_signin: { cleanup: "unconfirmed" } }]) {
      expect(signinAccountUnconfirmed(checkpoint)).toBe(false);
    }
    const unread = { ...running, accountUnconfirmed: true };
    const open = row({ signinTaskId: TASK, signinLiveUrl: LINK, signinReadyAt: now, signinExpiresAt: minutes(30) });
    expect(state(open, unread)).toMatchObject({ kind: "ready", accountUnconfirmed: true });
    expect(state(open, running)).not.toHaveProperty("accountUnconfirmed");
    // Another session's report never reaches this card.
    expect(state(open, { ...unread, id: "another" })).not.toHaveProperty("accountUnconfirmed");
    // The window then closed without the account: said so, not "before you finished signing in".
    expect(state(row({ signinTaskId: TASK, signinOutcome: "expired", signinExpiresAt: minutes(-5) }), { ...unread, status: "cancelled" }))
      .toMatchObject({ kind: "window_closed", accountUnconfirmed: true });
  });

  it("shows a closed window, not opening, while the worker closes it", () => {
    const passed = row({ signinTaskId: TASK, signinReadyAt: minutes(-31), signinExpiresAt: minutes(-1) });
    expect(state(passed, running)).toEqual({ kind: "window_closed", closedAt: minutes(-1), settling: true });
  });

  it("stays in Settings until an open sign-in ends when LinkedIn is switched off as a source", () => {
    const shown = (state: ReturnType<typeof linkedinCardState>) => [linkedinCardShown(state, true), linkedinCardShown(state, false)];
    const opened = { signinTaskId: TASK, signinLiveUrl: LINK, signinReadyAt: minutes(-1) };
    const card = (connection: LinkedinConnectionRow | null, task: SigninTaskRef | null) => linkedinCardState({ row: connection, task, lastReadAt: null, now });
    expect(shown(card(row({ signinTaskId: TASK }), { ...running, status: "queued" }))).toEqual([true, true]);
    expect(shown(card(row({ ...opened, signinExpiresAt: minutes(20) }), running))).toEqual([true, true]);
    // The window closed and the worker is still stopping its browser.
    expect(shown(card(row({ ...opened, signinExpiresAt: minutes(-1) }), running))).toEqual([true, true]);
    // Ended: cancelled, timed out, connected, or never started.
    expect(shown(card(row({ signinTaskId: TASK, signinOutcome: "cancelled" }), { ...running, status: "cancelled" }))).toEqual([true, false]);
    expect(shown(card(row({ signinOutcome: "expired", signinExpiresAt: minutes(-5) }), null))).toEqual([true, false]);
    expect(shown(card(row({ status: "connected", accountName: "Alex Morgan" }), null))).toEqual([true, false]);
    expect(shown(card(null, null))).toEqual([true, false]);
  });

  it("keeps a connected account when a switch attempt timed out", () => {
    expect(state(row({ status: "connected", accountName: "Alex Morgan", signinConnection: "zz", signinTaskId: TASK, signinOutcome: "expired", signinExpiresAt: minutes(-5) })).kind).toBe("connected");
  });

  it("ends a session whose task stopped or whose window passed", () => {
    const open = row({ signinTaskId: TASK, signinExpiresAt: minutes(10) });
    expect(staleSigninOutcome(open, running, now)).toBeNull();
    expect(staleSigninOutcome(open, { ...running, status: "cancelled" }, now)).toBe("cancelled");
    expect(staleSigninOutcome(open, { ...running, status: "failed" }, now)).toBe("failed");
    expect(staleSigninOutcome(open, null, now)).toBe("failed");
    // A queued request, or a claimed one never opened, ends exactly at its deadline; an open window gets the stop grace.
    expect(staleSigninOutcome({ ...open, signinExpiresAt: minutes(-0.1) }, { ...running, status: "queued", leaseExpiresAt: null }, now)).toBe("expired");
    expect(staleSigninOutcome({ ...open, signinExpiresAt: minutes(-0.1) }, running, now)).toBe("expired");
    expect(staleSigninOutcome({ ...open, signinReadyAt: minutes(-29), signinExpiresAt: minutes(-1) }, running, now)).toBeNull();
    expect(signinCleanupDeadline(now, 1_800).getTime() - now.getTime()).toBe((1_800 + 240) * 1_000);
    expect(staleSigninOutcome({ ...open, signinReadyAt: minutes(-30), signinExpiresAt: minutes(-3) }, running, now)).toBe("expired");
    // A running session whose worker stopped renewing its lease ends at once.
    expect(staleSigninOutcome(open, { ...running, leaseExpiresAt: minutes(-1) }, now)).toBe("failed");
    expect(staleSigninOutcome({ ...open, signinOutcome: "connected" }, null, now)).toBeNull();
  });
});

describe("searches and the LinkedIn connection", () => {
  it("asks for a sign-in that is seen to happen whenever a connection existed and is not read now", () => {
    // Connected and read: the owner wants another account.
    expect(linkedinSigninMode(row({ status: "connected", accountName: "Alex Morgan", signinConnection: "zz" }))).toBe("switch");
    // LinkedIn signed her out or asked for a check: an account the browser still holds must not reconnect by itself.
    expect(linkedinSigninMode(row({ status: "signed_out", accountName: "Alex Morgan", signinConnection: "zz" }))).toBe("fresh");
    // A sign-in from before readings were paced.
    expect(linkedinSigninMode(row({ status: "connected", accountName: "Alex Morgan", signinConnection: null }))).toBe("fresh");
    // Never connected.
    expect(linkedinSigninMode(row({ status: "not_connected" }))).toBe("connect");
    expect(linkedinSigninMode(null)).toBe("connect");
  });

  it("reads LinkedIn only while connected, and names the account to expect", () => {
    expect(linkedinSearchAdmission(["linkedin", "public"], row({ status: "connected", accountName: "Alex Morgan", signinConnection: "zz" })))
      .toEqual({ sources: ["linkedin", "public"], skipped: null, expectedName: "Alex Morgan", connectedAt: null });
    const connectedAt = new Date("2026-11-30T08:00:00Z");
    expect(linkedinSearchAdmission(["linkedin"], { status: "connected", accountName: "Alex Morgan", signinConnection: "zz", connectedAt }).connectedAt).toBe(connectedAt.toISOString());
    expect(linkedinSearchAdmission(["linkedin", "public"], row({ status: "signed_out", accountName: "Alex Morgan" })))
      .toEqual({ sources: ["public"], skipped: "signed_out", expectedName: null, connectedAt: null });
    expect(linkedinSearchAdmission(["linkedin", "public"], null)).toEqual({ sources: ["public"], skipped: "not_connected", expectedName: null, connectedAt: null });
    // A sign-in from before readings were paced names no connection: it is treated as signed out, and its account is not read.
    expect(linkedinSearchAdmission(["linkedin", "public"], row({ status: "connected", accountName: "Alex Morgan", signinConnection: null })))
      .toEqual({ sources: ["public"], skipped: "signed_out", expectedName: null, connectedAt: null });
    expect(linkedinSearchAdmission(["linkedin"], { status: "connected", accountName: "Alex Morgan" }).skipped).toBe("signed_out");
    expect(linkedinSearchAdmission(["linkedin"], row({ status: "signed_out" })).sources).toEqual([]);
    expect(linkedinSearchAdmission(["public"], null)).toEqual({ sources: ["public"], skipped: null, expectedName: null, connectedAt: null });
    // A retry starts again from the sources the search asked for.
    expect(requestedSearchSources({ sources: ["public"], requestedSources: ["public", "linkedin"] })).toEqual(["public", "linkedin"]);
    expect(requestedSearchSources({ sources: ["public", "linkedin"] })).toEqual(["public", "linkedin"]);
  });

  it("keeps why a LinkedIn-only search was cancelled, and what it asked for, in both disconnected states", () => {
    const stored = { purpose: "search_now", sources: ["linkedin"], execution: { sources: ["linkedin"], maxPages: 5 }, linkedinAccount: { expectedName: "Alex Morgan", connectedAt: null } };
    for (const [connection, skipped] of [[row({ status: "signed_out", accountName: "Alex Morgan" }), "signed_out"], [null, "not_connected"]] as const) {
      // The claim finds no source left, so the search is cancelled with this payload.
      const admission = linkedinSearchAdmission(requestedSearchSources(stored), connection);
      expect(admission).toMatchObject({ sources: [], skipped });
      const kept = sourcelessSearchPayload(stored, admission.skipped!);
      expect(kept).toEqual({ purpose: "search_now", sources: ["linkedin"], execution: { sources: ["linkedin"], maxPages: 5 }, requestedSources: ["linkedin"], linkedinSkipped: skipped });
      // A retry starts from what it asked for: LinkedIn again once connected, cancelled again while it is not.
      expect(linkedinSearchAdmission(requestedSearchSources(kept), row({ status: "connected", accountName: "Alex Morgan", signinConnection: "zz" }))).toMatchObject({ sources: ["linkedin"], skipped: null, expectedName: "Alex Morgan" });
      expect(linkedinSearchAdmission(requestedSearchSources(kept), connection)).toMatchObject({ sources: [], skipped });
    }
    // An owner Retry drops the old reason and keeps what the search asked for and its spend so far.
    const retried = payloadForRetry({ ...sourcelessSearchPayload(stored, "signed_out"), browserSpendUsd: 0.42 });
    expect(retried).toEqual({ purpose: "search_now", sources: ["linkedin"], execution: { sources: ["linkedin"], maxPages: 5 }, requestedSources: ["linkedin"], browserSpendUsd: 0.42 });
    expect(payloadForRetry({ sources: ["public"], requestedSources: ["public", "linkedin"], linkedinSkipped: "not_connected" })).toEqual({ sources: ["public"], requestedSources: ["public", "linkedin"] });
    expect(payloadForRetry({ jobId: "x" })).toEqual({ jobId: "x" });
    // The sources asked for survive even when an earlier claim had narrowed `sources`.
    expect(sourcelessSearchPayload({ sources: [], requestedSources: ["linkedin"], linkedinSkipped: "not_connected" }, "signed_out"))
      .toEqual({ sources: [], requestedSources: ["linkedin"], linkedinSkipped: "signed_out" });
    expect(sourcelessSearchMessage("signed_out")).toBe("Skipped: LinkedIn signed you out. Sign in again in Settings → Search.");
    expect(sourcelessSearchMessage("not_connected")).toBe("Skipped: LinkedIn is not connected. Connect it in Settings → Search.");
  });

  it("catches up to the last finished read, from one day to 30 days", () => {
    const day = 86_400;
    // No finished read in the last 30 days: look back the full 30.
    expect(linkedinCatchUpLookbackSeconds(now, null)).toBe(30 * day);
    expect(linkedinCatchUpLookbackSeconds(now, new Date(now.getTime() - 3 * 3_600_000))).toBe(day);
    expect(linkedinCatchUpLookbackSeconds(now, new Date(now.getTime() - 6 * day * 1_000))).toBe(6 * day);
    expect(linkedinCatchUpLookbackSeconds(now, new Date(now.getTime() - 45 * day * 1_000))).toBe(30 * day);
    expect(linkedinLookbackDays(day + 600)).toBe(1);
    expect(linkedinLookbackDays(6 * day)).toBe(6);
    expect(linkedinLookbackDays(5.2 * day)).toBe(6);
  });

  it("gives the assistant no LinkedIn instructions once the LinkedIn stage has run", () => {
    const task = { kind: "search" as const, payload: { sources: ["linkedin", "public"] }, attemptCount: 2 };
    const before = buildTaskContextInstructions(task).join("\n");
    expect(before).toContain("get_linkedin_scan_state");
    const after = { ...task, checkpoint: { linkedin_collection: { attempt: 2, collected: true } } };
    expect(linkedinStageFinished(after)).toBe(true);
    expect(buildTaskContextInstructions(after).join("\n")).not.toContain("get_linkedin_scan_state");
    expect(linkedinStageFinished({ ...task, checkpoint: { linkedin_collection: { attempt: 1, collected: true } } })).toBe(false);
  });
});

describe("LinkedIn card and Activity rendering", () => {
  const card = (state: Parameters<typeof LinkedinCardView>[0]["card"]["state"]) =>
    renderToStaticMarkup(<LinkedinCardView card={{ state, assistantLabel: "Orbit" }} timeZone="UTC" now={now} />);

  it("renders the approved wording for each state", () => {
    expect(card({ kind: "not_connected", attemptFailed: false })).toContain("Searches skip LinkedIn until you connect.");
    expect(card({ kind: "opening", taskId: TASK })).toContain("Orbit is opening the sign-in");
    const ready = card({ kind: "ready", taskId: TASK, liveUrl: LINK, expiresAt: minutes(30) });
    // Time left, not a clock time in the installation's timezone, which is not the phone's while she travels.
    expect(ready).toContain("30 minutes left to sign in");
    expect(ready).not.toContain("12:30");
    expect(card({ kind: "ready", taskId: TASK, liveUrl: LINK, expiresAt: new Date(now.getTime() + 40_000) })).toContain("Less than a minute left");
    const unread = card({ kind: "ready", taskId: TASK, liveUrl: LINK, expiresAt: minutes(12), accountUnconfirmed: true });
    expect(unread).toContain("Close the LinkedIn sign-in to finish");
    expect(unread).toContain("12 minutes left");
    expect(unread).toContain("Cancel");
    expect(unread).toContain('target="_blank"');
    expect(unread).not.toContain("Waiting for you to sign in");
    const unreadClosed = card({ kind: "window_closed", closedAt: minutes(-1), accountUnconfirmed: true });
    expect(unreadClosed).toContain("before Orbit could see which account");
    expect(unreadClosed).toContain("Try again");
    expect(ready).toContain('target="_blank"');
    expect(ready).toContain("Don’t share the link");
    // The live view has no address bar, so the card says where the page opens before she taps.
    expect(ready).toContain("opens LinkedIn’s own sign-in page in a browser Orbit runs for you, at live.browser-use.com, with no address bar");
    expect(card({ kind: "connected", accountName: "Alex Morgan", lastReadAt: minutes(-176) })).toContain("Last searched today 09:04");
    expect(card({ kind: "signed_out", signedOutAt: new Date("2026-11-26T10:00:00Z"), attemptFailed: false })).toContain("Signed out on 26 Nov");
    expect(card({ kind: "not_connected", attemptFailed: true })).toContain("Orbit couldn’t open the sign-in.");
    // Trying again would meet the same page, so she is pointed to the operator, not told to try again.
    const pageNotShown = card({ kind: "signed_out", signedOutAt: null, attemptFailed: true, signInPageNotShown: true });
    expect(pageNotShown).toContain("LinkedIn showed another page instead of its sign-in page, so nothing was saved.");
    expect(pageNotShown).toContain("Ask the person who set up Orbit to reset its LinkedIn browser first.");
    expect(pageNotShown).not.toContain("couldn’t open the sign-in");
    expect(pageNotShown).not.toContain("Try again.");
    // The note leads: the button that would meet the same page is not the card's main action.
    const startButton = (html: string) => html.match(/<button[^>]*class="([^"]*)"[^>]*>[^<]*(?:<[^>]+>[^<]*)*?(?:Sign in again|Connect LinkedIn)/)?.[1];
    expect(startButton(pageNotShown)).toContain("btn-ghost");
    expect(startButton(pageNotShown)).not.toContain("btn-primary");
    expect(startButton(card({ kind: "not_connected", attemptFailed: true, signInPageNotShown: true }))).toContain("btn-ghost");
    expect(startButton(card({ kind: "signed_out", signedOutAt: null, attemptFailed: true }))).toContain("btn-primary");
    expect(startButton(card({ kind: "not_connected", attemptFailed: true }))).toContain("btn-primary");
    const stopped = card({ kind: "not_connected", attemptFailed: true, stoppedAfterOpening: true });
    expect(stopped).toContain("The sign-in stopped before Orbit could see your account.");
    expect(stopped).not.toContain("couldn’t open the sign-in");
    expect(card({ kind: "window_closed", closedAt: minutes(-1) })).toContain("The link closed before you finished signing in.");
    expect(card({ kind: "window_closed", closedAt: minutes(-1) })).not.toContain("11:59");
    // A failed sign-in whose worker is still writing why: no advice and no button yet, and the card keeps checking.
    for (const finishing of [card({ kind: "not_connected", attemptFailed: true, settling: true }),
      card({ kind: "signed_out", signedOutAt: null, attemptFailed: true, settling: true })]) {
      expect(finishing).toContain("The last sign-in didn’t connect. Orbit is finishing it, and this updates in a few seconds.");
      expect(finishing).not.toContain("Try again");
      expect(finishing).not.toContain("couldn’t open the sign-in");
      expect(finishing).not.toContain("<button");
      expect(finishing).toContain('data-refresh="true"');
    }
    expect(card({ kind: "not_connected", attemptFailed: true })).toContain('data-refresh="false"');
    expect(card({ kind: "signed_out", signedOutAt: null, attemptFailed: true, signInPageNotShown: true })).toContain('data-refresh="false"');
    // While the worker is still closing the browser, a sign-in made in time may yet arrive.
    const settling = card({ kind: "window_closed", closedAt: minutes(-1), settling: true });
    expect(settling).toContain("checking whether you finished signing in");
    expect(settling).not.toContain("Nothing was saved");
    expect(settling).not.toContain("Try again");
  });

  it("renders the sign-in link only in the ready state", () => {
    for (const state of [{ kind: "opening" as const, taskId: TASK }, { kind: "connected" as const, accountName: "Alex Morgan", lastReadAt: null }]) {
      expect(card(state)).not.toContain("live.browser-use.com");
    }
  });

  const base = { executor: "codex", attemptCount: 1, maxAttempts: 1, createdAt: now, updatedAt: now, availableAt: now, startedAt: now,
    completedAt: now, requestId: null, snapshotId: null, parentTaskId: null, resultHash: null, claimedBy: null, leaseExpiresAt: null,
    scheduledFor: null, externalRef: null, lastError: null, checkpoint: {} };

  it("names the days a catch-up read covered", () => {
    const task = { ...base, id: TASK, kind: "search", status: "succeeded", dedupeKey: "search", payload: { sources: ["linkedin", "public"] },
      result: { summary: "Done.", linkedin_coverage: { phase: "daily_1d", complete: true, fresh: { lookback_seconds_at_start: 6 * 86_400, scan_started_at: now.toISOString() } } } } as AgentTaskRecord;
    expect(renderToStaticMarkup(<AgentTaskList tasks={[task]} timeZone="UTC" />)).toContain("LinkedIn search: past 6 days, since 26 Nov.");
    const daily = { ...task, result: { ...task.result, linkedin_coverage: { phase: "daily_1d", complete: true, fresh: { lookback_seconds_at_start: 86_400, scan_started_at: now.toISOString() } } } } as AgentTaskRecord;
    expect(renderToStaticMarkup(<AgentTaskList tasks={[daily]} timeZone="UTC" />)).toContain("LinkedIn daily search: past day.");
  });

  it("labels sign-in sessions and skipped LinkedIn without offering Retry", () => {
    const signin = { ...base, id: TASK, kind: "linkedin_signin", status: "cancelled", dedupeKey: "signin", payload: {}, result: null } as AgentTaskRecord;
    const html = renderToStaticMarkup(<AgentTaskList tasks={[signin]} timeZone="UTC" />);
    expect(html).toContain("LinkedIn sign-in");
    expect(html).not.toContain("Retry");
    const skipped = { ...base, id: "22222222-2222-4222-8222-222222222222", kind: "search", status: "succeeded", dedupeKey: "skipped", result: { summary: "Done." }, payload: { sources: ["public"], linkedinSkipped: "signed_out" } } as AgentTaskRecord;
    const place = '<a class="link" href="/settings?tab=search#linkedin">Settings → Search</a>';
    expect(renderToStaticMarkup(<AgentTaskList tasks={[skipped]} timeZone="UTC" />)).toContain(`LinkedIn skipped: signed out. Sign in again in ${place}.`);
    // A search cancelled for having no other source says why once, in its error line.
    for (const reason of ["signed_out", "not_connected"] as const) {
      const cancelled = { ...skipped, status: "cancelled", result: null, lastError: sourcelessSearchMessage(reason), payload: sourcelessSearchPayload({ sources: ["linkedin"] }, reason) } as AgentTaskRecord;
      const cancelledHtml = renderToStaticMarkup(<AgentTaskList tasks={[cancelled]} timeZone="UTC" />);
      expect(cancelledHtml).toContain(sourcelessSearchMessage(reason).replace("Settings → Search", place));
      expect(cancelledHtml).not.toContain("LinkedIn skipped:");
      expect(cancelledHtml).toContain("Retry");
      // Queued again by Retry: the next claim decides, so the old reason is not shown.
      const requeued = { ...cancelled, status: "queued", lastError: null } as AgentTaskRecord;
      expect(renderToStaticMarkup(<AgentTaskList tasks={[requeued]} timeZone="UTC" />)).not.toContain("LinkedIn skipped:");
    }
  });
});

describe("bringing a grown LinkedIn card into view", () => {
  // A 390 × 844 phone: the app bar covers the top 68 px and the bottom navigation the last 62.
  const view = { top: 68, bottom: 782 };

  it("scrolls the card's last line above the bottom navigation, keeping its top below the app bar", () => {
    // Waiting for the sign-in: the card grew from 300 to 420 px and now ends under the navigation.
    expect(revealScrollDelta({ top: 400, bottom: 820 }, view)).toBe(50);
    const moved = { top: 400 - 50, bottom: 820 - 50 };
    expect(moved.bottom).toBeLessThanOrEqual(view.bottom);
    expect(moved.top).toBeGreaterThanOrEqual(view.top);
  });

  it("leaves the page alone when the card is already in full view or entirely off screen", () => {
    expect(revealScrollDelta({ top: 100, bottom: 700 }, view)).toBe(0);
    expect(revealScrollDelta({ top: 900, bottom: 1300 }, view)).toBe(0);
    expect(revealScrollDelta({ top: -500, bottom: 40 }, view)).toBe(0);
  });

  it("brings a card whose top is under the app bar down below it", () => {
    expect(revealScrollDelta({ top: 20, bottom: 500 }, view)).toBe(-60);
  });

  it("shows the last line first when the card is taller than the space", () => {
    expect(revealScrollDelta({ top: 300, bottom: 1100 }, view)).toBe(330);
    expect(revealScrollDelta({ top: 0, bottom: 760 }, view)).toBe(0);
  });
});

describe("arriving at the LinkedIn card from Home", () => {
  const address = (hash: string) => {
    const replaceState = vi.fn();
    return { replaceState, page: { location: { hash, pathname: "/settings", search: "?tab=search" }, history: { replaceState } } };
  };

  it("takes #linkedin off the address, leaving Next.js to carry its own history state over", () => {
    const { replaceState, page } = address("#linkedin");
    expect(forgetLinkedinFragment(page)).toBe(true);
    // null, not history.state: Next.js only updates its copy of the address for state it did not write.
    expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "/settings?tab=search");
  });

  it("leaves any other address alone", () => {
    for (const hash of ["", "#other"]) {
      const { replaceState, page } = address(hash);
      expect(forgetLinkedinFragment(page)).toBe(false);
      expect(replaceState).not.toHaveBeenCalled();
    }
  });
});
