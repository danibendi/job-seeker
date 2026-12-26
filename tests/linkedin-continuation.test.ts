import { describe, expect, it } from "vitest";
import { linkedinContinuation, linkedinContinuesLater } from "../src/lib/linkedin-continuation";

const example = () => ({
  currentPolicyHash: "current", payload: { browserSpendUsd: 0.05 },
  result: { resume_required: true, provider_blocked: false, collection: { page_receipts: 40, detail_acknowledgements: 90 }, browser_usage: { status: "stopped", browserCost: "0.003", proxyCost: "0.09" } },
  coverage: { phase: "bootstrap_30d", complete: false, backfill: { plan_hash: "plan", policy_hash: "current" }, gaps: [{ kind: "run_stopped", reason: "time_budget" }] },
});
describe("durable collection continuation", () => {
  it("leaves a verified budget stop to the next reading and carries provider cost", () => {
    // One task is one reading: what it left is never read by a follow-up task.
    const decision = linkedinContinuation(example());
    expect(decision).toMatchObject({ resume: false, reason: "next_sitting", phase: "bootstrap_30d", browserBudgetUsd: 2 });
    expect(decision?.browserSpendUsd).toBeCloseTo(0.143);
    expect(linkedinContinuesLater({ linkedin_continuation: decision })).toBe(true);
    expect(linkedinContinuesLater({ linkedin_continuation: { resume: true, reason: "continue" } })).toBe(true);
    expect(linkedinContinuesLater({ linkedin_continuation: { resume: false, reason: "source_gap" } })).toBe(false);
    expect(linkedinContinuesLater(null)).toBe(false);
  });
  it("stops after completion, policy change, or a source gap", () => {
    for (const mutate of [
      (x: ReturnType<typeof example>) => { x.coverage.complete = true; },
      (x: ReturnType<typeof example>) => { x.currentPolicyHash = "changed"; },
      (x: ReturnType<typeof example>) => { x.result.provider_blocked = true; },
      (x: ReturnType<typeof example>) => { x.coverage.gaps[0].reason = "authentication_required"; },
    ]) {
      const value = example(); mutate(value);
      expect(linkedinContinuation(value)?.resume).toBe(false);
      expect(linkedinContinuation(value)?.reason).not.toBe("next_sitting");
    }
  });
  it("keeps accessible work for the next reading while retaining a source cap in another lane", () => {
    const value = example();
    value.coverage.gaps.push({kind: "lane_stopped", reason: "source_cap"});
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "next_sitting" });
    value.result.collection = {page_receipts: 0, detail_acknowledgements: 0};
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "no_resumable_progress" });
  });
  it("leaves the rest to the next reading when the last permitted job page ended a result page", () => {
    // Nothing is waiting to be named in a gap: no job page is pending, yet
    // further result pages are unread. The reading's own record says why it stopped.
    const value = example();
    value.coverage.gaps = [];
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "no_resumable_progress" });
    for (const stopReason of ["job_allowance", "page_allowance", "time_allowance"]) {
      (value.result as Record<string, unknown>).pace = { schemaVersion: 1, attempt: 1, stopReason, left: { jobPages: 0, searches: 2 } };
      expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "next_sitting" });
      // The same record inside a search that also read other sources.
      expect(linkedinContinuation({ ...value, result: { linkedin_collection: value.result, public_web: {} } })).toMatchObject({ reason: "next_sitting" });
    }
    // A reading that finished, or that left nothing it could resume, is not waiting for another.
    (value.result as Record<string, unknown>).pace = { schemaVersion: 1, attempt: 1, stopReason: "finished" };
    expect(linkedinContinuation(value)).toMatchObject({ reason: "no_resumable_progress" });
    (value.result as Record<string, unknown>).pace = { schemaVersion: 1, attempt: 1, stopReason: "job_allowance" };
    value.result.resume_required = false;
    expect(linkedinContinuation(value)).toMatchObject({ reason: "no_resumable_progress" });
  });
  it("says the next reading carries on whatever this task's own browser figures are", () => {
    // What a reading left is read by a later reading, never by this task again.
    // So that does not depend on this task's browser: one that used the
    // operator's own local browser has no provider figures at all...
    const local = example();
    (local.result as Record<string, unknown>).browser_usage = {};
    (local.result as Record<string, unknown>).pace = { schemaVersion: 1, attempt: 1, stopReason: "job_allowance", left: { jobPages: 6, searches: 1 } };
    local.coverage.gaps = [];
    expect(linkedinContinuation(local)).toMatchObject({ resume: false, reason: "next_sitting", browserSpendUsd: null });
    expect(linkedinContinuesLater({ linkedin_continuation: linkedinContinuation(local) })).toBe(true);
    // ...one whose hosted browser did not confirm it stopped has none that are final...
    const unconfirmed = example();
    unconfirmed.result.browser_usage.status = "active";
    expect(linkedinContinuation(unconfirmed)).toMatchObject({ resume: false, reason: "next_sitting" });
    // ...and one that spent more than the task's own browser figure still left work for the next reading.
    const spent = example();
    spent.payload.browserSpendUsd = 1.95;
    expect(linkedinContinuation(spent)).toMatchObject({ resume: false, reason: "next_sitting", browserBudgetUsd: 2 });
  });
  it("names the task's browser figures only when no reading is waiting to carry on", () => {
    const value = example();
    value.coverage = { ...value.coverage, phase: "daily_1d", fresh: value.coverage.backfill } as typeof value.coverage;
    // A search queued with the earlier ceiling keeps the figure stored with it.
    (value.payload as Record<string, unknown>).browserBudgetsUsd = { daily_1d: 0.10 };
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "next_sitting", browserBudgetUsd: 0.10 });
    delete (value.payload as Record<string, unknown>).browserBudgetsUsd;
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "next_sitting", browserBudgetUsd: 2 });
    // Nothing was left that a reading could resume: the figures are what is said.
    value.result.resume_required = false;
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "no_resumable_progress", browserBudgetUsd: 2 });
    value.payload.browserSpendUsd = 1.95;
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "browser_budget", browserBudgetUsd: 2 });
    (value.payload as Record<string, unknown>).browserBudgetsUsd = { daily_1d: 0.10 };
    value.payload.browserSpendUsd = 0.05;
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "browser_budget", browserBudgetUsd: 0.10 });
    value.result.browser_usage.proxyCost = "";
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "browser_usage_unconfirmed" });
    value.result.browser_usage.proxyCost = "0.09";
    value.result.browser_usage.status = "active";
    expect(linkedinContinuation(value)).toMatchObject({ resume: false, reason: "browser_usage_unconfirmed" });
  });
});
