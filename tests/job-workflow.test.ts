import { describe, expect, it } from "vitest";
import { availableJobTransitions, canReachDestination, canTransitionJob, isJobDestination, jobDestinations, JOB_DESTINATION_LABELS, JOB_STATUS_LABELS, moveMessage, plainStageNames, quickAdvanceStatus, resolveJobDestination, savedForLaterAfterMoves, stageLabel } from "../src/lib/job-workflow";

describe("job workflow", () => {
  it("never quick-advances terminal or offer states", () => {
    expect(quickAdvanceStatus("offer")).toBeNull();
    expect(quickAdvanceStatus("rejected")).toBeNull();
    expect(quickAdvanceStatus("archived")).toBeNull();
  });

  it("advances active states without no-op transitions", () => {
    expect(quickAdvanceStatus("sourced")).toBe("to_apply");
    expect(quickAdvanceStatus("interviewing")).toBe("offer");
    expect(canTransitionJob("interviewing", "interviewing")).toBe(false);
  });

  it("limits terminal-state changes to explicit recovery or archiving", () => {
    expect(availableJobTransitions("rejected")).toEqual(["archived"]);
    expect(canTransitionJob("irrelevant", "sourced")).toBe(true);
    expect(canTransitionJob("offer", "to_apply")).toBe(false);
  });

  it("splits sourced into review and saved-for-later destinations", () => {
    expect(jobDestinations("sourced", false)).toEqual(["later", "to_apply", "irrelevant", "archived"]);
    expect(jobDestinations("sourced", true)).toEqual(["sourced", "to_apply", "irrelevant", "archived"]);
    expect(jobDestinations("to_apply", false)).toEqual(["sourced", "later", "applied", "irrelevant", "withdrawn", "archived"]);
    expect(jobDestinations("archived", false)).toEqual([]);
  });

  it("only lets a job be dropped where it can actually go", () => {
    expect(canReachDestination("sourced", false, "applied")).toBe(false);
    expect(canReachDestination("sourced", false, "later")).toBe(true);
    expect(canReachDestination("sourced", true, "later")).toBe(false);
    expect(canReachDestination("irrelevant", true, "sourced")).toBe(true);
    expect(canReachDestination("applied", false, "rejected")).toBe(true);
  });

  it("resolves destinations to a status plus triage flag", () => {
    expect(resolveJobDestination("later")).toEqual({ status: "sourced", triaged: true });
    expect(resolveJobDestination("sourced")).toEqual({ status: "sourced", triaged: false });
    expect(resolveJobDestination("applied")).toEqual({ status: "applied", triaged: null });
    expect(isJobDestination("later")).toBe(true);
    expect(isJobDestination("nowhere")).toBe(false);
  });

  it("names the first stage as the Pipeline tabs do, never Sourced", () => {
    expect(stageLabel("sourced", null)).toBe("To review");
    expect(stageLabel("sourced", new Date("2026-01-05T09:00:00Z"))).toBe("Saved for later");
    expect(stageLabel("sourced", true)).toBe("Saved for later");
    expect(stageLabel("to_apply", new Date("2026-01-05T09:00:00Z"))).toBe("Shortlisted");
    expect(stageLabel("irrelevant", null)).toBe("Passed");
    expect(Object.values(JOB_STATUS_LABELS)).not.toContain("Sourced");
    expect(JOB_DESTINATION_LABELS.sourced).toBe("To review");
    expect(JOB_DESTINATION_LABELS.later).toBe("Saved for later");
  });

  it("writes Timeline moves with stage names, not stored codes", () => {
    expect(moveMessage({ status: "sourced", triaged: null }, { status: "to_apply", triaged: null })).toBe("Moved role from To review to Shortlisted.");
    expect(moveMessage({ status: "sourced", triaged: new Date("2026-01-05T09:00:00Z") }, { status: "to_apply", triaged: true })).toBe("Moved role from Saved for later to Shortlisted.");
    expect(moveMessage({ status: "to_apply", triaged: true }, { status: "sourced", triaged: true })).toBe("Moved role from Shortlisted to Saved for later.");
    expect(moveMessage({ status: "to_apply", triaged: true }, { status: "sourced", triaged: false })).toBe("Moved role from Shortlisted to To review.");
    expect(moveMessage({ status: "applied", triaged: true }, { status: "screening", triaged: true })).toBe("Moved role from Applied to Recruiter screening.");
  });
  it("shows older Timeline lines with today's stage names and leaves every other line alone", () => {
    expect(plainStageNames("Moved role from sourced to to_apply.")).toBe("Moved role from To review to Shortlisted.");
    expect(plainStageNames("Moved role to interviewing.")).toBe("Moved role to Interviewing.");
    expect(plainStageNames("Undid the move to applied.")).toBe("Undid the move to Applied.");
    expect(plainStageNames("Moved role from Saved for later to Shortlisted.")).toBe("Moved role from Saved for later to Shortlisted.");
    expect(plainStageNames("Moved role from Applied to Offer.")).toBe("Moved role from Applied to Offer.");
    expect(plainStageNames("Asked whether the offer applied to remote staff.")).toBe("Asked whether the offer applied to remote staff.");
  });

  describe("where each move in a role's history left it", () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 9, minute));
    const move = (minute: number, fromTriaged: boolean | null) => ({ createdAt: at(minute), fromTriaged });
    const switched = (minute: number, savedForLater: boolean) => ({ type: "triage_changed", createdAt: at(minute), payload: { saved_for_later: savedForLater } });
    const later = (minute: number) => ({ type: "feedback_added", createdAt: at(minute), payload: { verdict: "maybe", resulting_status: "sourced" } });

    it("reads the newest move from the role as it is now, and older ones from where the next move started", () => {
      expect(savedForLaterAfterMoves([move(30, true), move(20, false), move(10, null)], [], true)).toEqual([true, true, false]);
      expect(savedForLaterAfterMoves([move(10, null)], [], false)).toEqual([false]);
    });

    it("keeps a move to To review as it was when the role is saved for later afterwards", () => {
      // Shortlisted → To review at :20, then Saved for later from the Board at :25.
      expect(savedForLaterAfterMoves([move(20, false), move(10, false)], [switched(25, true)], true)).toEqual([false, false]);
      // The same with "Later" on the review card, and a Shortlist after it whose row says it came from Saved for later.
      expect(savedForLaterAfterMoves([move(30, true), move(20, false), move(10, false)], [later(25)], true)).toEqual([true, false, false]);
    });

    it("keeps a move to Saved for later as it was when the role is returned to review afterwards", () => {
      expect(savedForLaterAfterMoves([move(20, false), move(10, false)], [switched(25, false)], false)).toEqual([true, false]);
      // Two switches after one move: the first one tells where the move went.
      expect(savedForLaterAfterMoves([move(10, null)], [switched(15, false), switched(12, true)], false)).toEqual([false]);
    });

    it("looks only at switches between a move and the next one, and ignores other activity", () => {
      const activity = [switched(5, true), switched(35, false), { type: "feedback_added", createdAt: at(15), payload: { verdict: "relevant" } }, { type: "note_added", createdAt: at(16), payload: { note: "Called them" } }, { type: "triage_changed", createdAt: at(17), payload: null }];
      expect(savedForLaterAfterMoves([move(30, true), move(20, true), move(10, null)], activity, false)).toEqual([true, true, true]);
    });
  });
});
