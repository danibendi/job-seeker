import { describe, expect, it } from "vitest";
import { NO_EVALUATIONS, formatSearchWhen, ownerSearchInProgress, searchListLength, searchOutcome, usualSearchMinutes, type SearchRowTask } from "../src/lib/search-history";

const now = new Date("2026-11-29T15:00:00Z");
const task = (overrides: Partial<SearchRowTask> = {}): SearchRowTask => ({
  id: "11111111-1111-4111-8111-111111111111", status: "succeeded", createdAt: new Date("2026-11-29T09:00:00Z"), leaseExpiresAt: null, result: {}, ...overrides,
});

describe("Activity search rows", () => {
  it("says how long a running search has taken and what is usual", () => {
    const running = (startedAt: string) => task({ status: "running", startedAt: new Date(startedAt), leaseExpiresAt: new Date("2026-11-29T15:05:00Z") });
    expect(searchOutcome(running("2026-11-29T14:56:40Z"), NO_EVALUATIONS, null, now, 5).label).toBe("Searching · 3 min, usually about 5");
    expect(searchOutcome(running("2026-11-29T14:59:30Z"), NO_EVALUATIONS, null, now, 5).label).toBe("Searching · usually about 5 min");
    expect(searchOutcome(running("2026-11-29T14:56:40Z"), NO_EVALUATIONS, null, now).label).toBe("Searching · 3 min");
    expect(searchOutcome(running("2026-11-29T14:59:30Z"), NO_EVALUATIONS, null, now).label).toBe("Searching");

    const run = (minutes: number, status = "succeeded") => ({ status, startedAt: now, completedAt: new Date(now.getTime() + minutes * 60_000) });
    expect(usualSearchMinutes([run(4), run(1, "failed"), run(60), run(6)])).toBe(6);
    expect(usualSearchMinutes([run(4), run(6), run(1, "cancelled")])).toBeNull();
    // Only the latest five count.
    expect(usualSearchMinutes([run(4), run(4), run(4), run(9), run(9), run(9), run(9)])).toBe(4);
  });

  it("describes each search in plain words, folding in its LinkedIn evaluations", () => {
    expect(searchOutcome(task(), { total: 5, active: 0, succeeded: 5 }, null, now)).toMatchObject({ kind: "done", label: "Done · 5 roles checked" });
    expect(searchOutcome(task(), { total: 1, active: 0, succeeded: 1 }, null, now).label).toBe("Done · 1 role checked");
    expect(searchOutcome(task(), NO_EVALUATIONS, null, now).label).toBe("Done");
    expect(searchOutcome(task(), { total: 14, active: 0, succeeded: 12 }, null, now).label).toBe("Done · 12 of 14 roles checked");
    expect(searchOutcome(task(), { total: 3, active: 0, succeeded: 0 }, null, now).label).toBe("Done · 0 of 3 roles checked");
    expect(searchOutcome(task(), { total: 14, active: 8, succeeded: 6 }, null, now)).toMatchObject({ kind: "checking", label: "Checking roles · 6 of 14" });
    expect(searchOutcome(task({ result: { status: "partial", linkedin_continuation: { resume: true } } }), NO_EVALUATIONS, null, now).label).toBe("Partly done · continues next search");
    // A paced reading leaves the rest to the next one instead of queueing a follow-up task.
    expect(searchOutcome(task({ result: { status: "partial", linkedin_continuation: { resume: false, reason: "next_sitting" } } }), NO_EVALUATIONS, null, now).label).toBe("Partly done · continues next search");
    expect(searchOutcome(task({ result: { status: "partial", linkedin_continuation: { resume: false, reason: "source_gap" } } }), NO_EVALUATIONS, null, now).label).toBe("Partly done");
    expect(searchOutcome(task({ status: "failed" }), NO_EVALUATIONS, null, now)).toMatchObject({ tone: "bad", label: "Didn’t finish" });
    expect(searchOutcome(task({ status: "cancelled" }), NO_EVALUATIONS, null, now).label).toBe("Cancelled");
    expect(searchOutcome(task({ status: "waiting_for_user" }), NO_EVALUATIONS, "Orbit is paused", now).label).toBe("On hold");
  });

  it("says why a queued search waits, and treats a stopped run as waiting", () => {
    expect(searchOutcome(task({ status: "queued" }), NO_EVALUATIONS, "Orbit is paused", now).label).toBe("Waiting · Orbit is paused");
    expect(searchOutcome(task({ status: "queued" }), NO_EVALUATIONS, null, now).label).toBe("Waiting");
    expect(searchOutcome(task({ status: "running", leaseExpiresAt: new Date("2026-11-29T15:05:00Z") }), NO_EVALUATIONS, null, now).label).toBe("Searching");
    expect(searchOutcome(task({ status: "running", leaseExpiresAt: new Date("2026-11-29T14:00:00Z") }), NO_EVALUATIONS, null, now).kind).toBe("waiting");
  });

  it("labels the time relative to today in the workspace time zone", () => {
    expect(formatSearchWhen(new Date("2026-11-29T14:12:00Z"), now, "Europe/London")).toBe("Today 14:12");
    expect(formatSearchWhen(new Date("2026-11-28T09:00:00Z"), now, "Europe/London")).toBe("Yesterday 09:00");
    expect(formatSearchWhen(new Date("2026-11-27T09:00:00Z"), now, "Europe/London")).toBe("Fri 27 Nov 09:00");
    expect(formatSearchWhen(new Date("2025-12-30T09:00:00Z"), now, "Europe/London")).toBe("Tue 30 Dec 2025 09:00");
    // 23:30 UTC on the 28th is already the 29th in Prague.
    expect(formatSearchWhen(new Date("2026-11-28T23:30:00Z"), now, "Europe/Prague")).toBe("Today 00:30");
  });

  it("pages the list 20 at a time within a bound", () => {
    expect(searchListLength(undefined)).toBe(20);
    expect(searchListLength("40")).toBe(40);
    expect(searchListLength("33")).toBe(40);
    expect(searchListLength("-5")).toBe(20);
    expect(searchListLength("100000")).toBe(500);
  });

  it("hides Search now for a search the owner waits for, never for a reading the app planned", () => {
    expect(ownerSearchInProgress({ purpose: "search_now", status: "open", payload: {} })).toBe(true);
    expect(ownerSearchInProgress({ purpose: "scheduled_search", status: "in_progress", payload: null })).toBe(true);
    // The planned LinkedIn reading may wait hours for its drawn start.
    expect(ownerSearchInProgress({ purpose: "scheduled_search", status: "open", payload: { linkedinSitting: true } })).toBe(false);
    expect(ownerSearchInProgress({ purpose: "scheduled_search", status: "in_progress", payload: { linkedinSitting: true } })).toBe(false);
    // Only the exact marker the app writes counts.
    expect(ownerSearchInProgress({ purpose: "search_now", status: "open", payload: { linkedinSitting: "true" } })).toBe(true);
    expect(ownerSearchInProgress({ purpose: "search_now", status: "answered", payload: {} })).toBe(false);
    expect(ownerSearchInProgress({ purpose: "question", status: "open", payload: {} })).toBe(false);
  });
});
