import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewValidationError } from "../src/lib/search-review";
import { REVIEW_ACTION_FAILED, runReviewAction } from "../src/lib/search-review-action";
import { reviewFailureReason, reviewWorkerText } from "../src/lib/search-review-store";

describe("search review failure categories", () => {
  // The fixed messages of the Codex adapter (scripts/compass_worker/codex.py) and of lease recovery.
  const adapterMessages: Array<[string, string]> = [
    ["Codex stopped because the ChatGPT subscription usage limit was reached. This worker is paused and takes no new tasks. Resume the worker when access returns, then retry this task.", "Usage limit reached"],
    ["Codex stopped because the worker's ChatGPT sign-in is missing or expired. This worker is paused and takes no new tasks. Sign in again on the worker host, resume the worker, then retry this task.", "Sign-in required"],
    ["This Codex CLI version rejected the worker's fixed settings. Update the worker package or Codex, then retry.", "Worker needs an update"],
    ["Codex could not use the configured model with this account. Change the worker's model setting, then retry.", "Model unavailable"],
    ["Codex could not connect to Job Seeker's task tools.", "Could not connect"],
    ["Codex was briefly rate limited by the model provider.", "Briefly rate limited"],
    ["Codex lost its connection to the model provider.", "Could not connect"],
    ["Codex task exceeded its 1800 second time limit", "Timed out"],
    ["Codex could not be started on the worker host.", "Could not start"],
    ["Worker lease expired", "Stopped responding"],
    ["Task was cancelled", "Cancelled"],
    ["Codex exited with status 1", "Something went wrong"],
  ];

  it.each(adapterMessages)("%s", (message, category) => {
    expect(reviewWorkerText(message)).toBe(category);
    // The category is stored, then mapped again when shown.
    expect(reviewWorkerText(category)).toBe(category);
    expect(reviewFailureReason(category, "failed")).toBe(category);
  });

  it("keeps no free text a model could have written", () => {
    expect(reviewWorkerText("Synthetic private answer: prefers remote roles")).toBe("Something went wrong");
    expect(reviewWorkerText({ message: "not text" })).toBe("Something went wrong");
  });
});

describe("search review action failures", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("returns a validation problem in its own words without logging", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await runReviewAction("answer", async () => { throw new ReviewValidationError("Answer at least one question"); })).toEqual({ ok: false, error: "Answer at least one question" });
    expect(logged).not.toHaveBeenCalled();
  });

  it("logs only the action and error code of an unexpected failure", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The shape of a database driver error: the message quotes the query and its parameters.
    const failure = Object.assign(new Error("Failed query: update \"search_reviews\" set \"answers\" = $1\nparams: {\"anythingElse\":\"synthetic private answer\"}"), { cause: Object.assign(new Error("invalid input syntax for type json: synthetic private answer"), { code: "22P02" }) });
    expect(await runReviewAction("answer", async () => { throw failure; })).toEqual({ ok: false, error: REVIEW_ACTION_FAILED });
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0]).toEqual(["[search-review] action failed", { action: "answer", code: "22P02" }]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain("synthetic private answer");
  });

  it("lets a Next.js redirect signal through", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { redirect } = await import("next/navigation");
    await expect(runReviewAction("start", async () => redirect("/settings"))).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
    expect(logged).not.toHaveBeenCalled();
  });
});
