import { describe, expect, it } from "vitest";
import {
  afterDelivery,
  owedDevices,
  answerNotification,
  clip,
  deviceReceives,
  failedTaskNotification,
  LINKEDIN_SIGNED_OUT_NOTIFICATION,
  firstLine,
  pausedWorkerNotification,
  searchNotification,
  tailoringNotification,
  waitingTaskNotification,
  watchlistNotification,
  type NotificationSwitches,
} from "../src/lib/notification-messages";

const off: NotificationSwitches = {
  highFitJobs: false, dailySummary: false, weeklyDigest: false, tailoringReady: false, requestAnswered: false,
  interviewReminders: false, followUpsDue: false, watchlistFindings: false, automationFailures: false, minimumFitScore: 80,
};
const role = (id: string, fitScore: number | null, title = `Role ${id}`, company = "Northstar Loom Labs") => ({ id, title, company, fitScore });

describe("search notifications", () => {
  it("names the one high-fit role and opens it", () => {
    expect(searchNotification([role("a", 70), role("b", 92, "Design Program Manager")], { ...off, highFitJobs: true })).toEqual({
      category: "high_fit",
      title: "1 new high-fit role",
      body: "Design Program Manager at Northstar Loom Labs (92). 2 new roles in all.",
      url: "/jobs/b",
    });
  });

  it("sends one message for several high-fit roles and opens the review list", () => {
    const message = searchNotification([role("a", 92, "Design Program Manager"), role("b", 85), role("c", 60), role("d", 79), role("e", null)], { ...off, highFitJobs: true, dailySummary: true });
    expect(message).toEqual({
      category: "high_fit",
      title: "2 new high-fit roles",
      body: "Design Program Manager at Northstar Loom Labs (92) and 1 more. 5 new roles in all.",
      url: "/pipeline?stage=sourced",
    });
  });

  it("falls back to the summary, and says when nothing was found", () => {
    expect(searchNotification([role("a", 70), role("b", 79, "Design Operations Partner", "Mossline Analytics")], { ...off, highFitJobs: true, dailySummary: true })).toMatchObject({
      category: "summary", title: "Search finished: 2 new roles", body: "Best fit: Design Operations Partner at Mossline Analytics (79).",
    });
    expect(searchNotification([], { ...off, dailySummary: true })).toEqual({ category: "summary", title: "Search finished: no new roles", body: null, url: "/pipeline?stage=sourced" });
    // A planned LinkedIn reading is one of several short sittings: empty, it sends nothing; with roles it reads as any search.
    expect(searchNotification([], { ...off, highFitJobs: true, dailySummary: true }, { quietWhenEmpty: true })).toBeNull();
    expect(searchNotification([role("a", 70)], { ...off, dailySummary: true }, { quietWhenEmpty: true })).toEqual(searchNotification([role("a", 70)], { ...off, dailySummary: true }));
  });

  it("does not call an unscored role the best fit", () => {
    expect(searchNotification([role("a", null, "Design Lead"), role("b", null)], { ...off, dailySummary: true })?.body).toBe("Design Lead at Northstar Loom Labs and 1 more.");
  });

  it("sends nothing when neither switch applies", () => {
    expect(searchNotification([role("a", 92)], off)).toBeNull();
    expect(searchNotification([role("a", 70)], { ...off, highFitJobs: true })).toBeNull();
  });

  it("counts a role saved twice once", () => {
    expect(searchNotification([role("a", 92), role("a", 92)], { ...off, highFitJobs: true })?.title).toBe("1 new high-fit role");
  });
});

describe("other notifications", () => {
  it("quotes the question and opens its answer on the role's page, or the requests list", () => {
    expect(answerNotification("Orbit", "Does Northstar sponsor visas?", "job-1", "req-1")).toEqual({ category: "answer", title: "Orbit answered your question", body: "“Does Northstar sponsor visas?”", url: "/jobs/job-1?answer=req-1" });
    expect(answerNotification("Orbit", "Which roles are new?", null, "req-2").url).toBe("/activity?tab=requests");
  });

  it("describes CV changes, watchlist news and problems", () => {
    expect(tailoringNotification("t1", 3, { title: "Design Program Manager", company: "Northstar Loom Labs" })).toEqual({ category: "tailoring", title: "3 CV changes to review", body: "Design Program Manager at Northstar Loom Labs", url: "/cv?tailoring=t1" });
    expect(watchlistNotification("Northstar Loom Labs", "## Update\n- Found the **Design Program Manager** role.\n- Other")).toMatchObject({ title: "Watchlist: news at Northstar Loom Labs", body: "Found the Design Program Manager role." });
    expect(failedTaskNotification("search", "Timed out after 20 minutes.\nStack trace")).toMatchObject({ category: "problem", title: "A search failed", body: "Timed out after 20 minutes.", url: "/operator" });
    expect(pausedWorkerNotification("Orbit", "usage_limit", true)).toMatchObject({ title: "Orbit is paused", body: "Usage limit reached. Resume it in Activity.", url: "/activity" });
    // Activity offers no Resume when another worker still runs the work, so the message names Operator.
    expect(pausedWorkerNotification("Orbit", "usage_limit", false)).toMatchObject({ title: "Orbit is paused", body: "Usage limit reached. Resume it in Operator.", url: "/operator" });
    expect(pausedWorkerNotification("Orbit", "login_required", false)).toMatchObject({ title: "Orbit is paused", body: "Its sign-in expired. Resume it in Operator.", url: "/operator" });
    expect(pausedWorkerNotification("Orbit", "login_required", true)).toMatchObject({ body: "Its sign-in expired. Resume it in Operator.", url: "/operator" });
    expect(waitingTaskNotification("search", "", true)).toMatchObject({ category: "problem", title: "LinkedIn needs you to sign in again", body: "Sign in again in Settings, then retry the search in Operator.", url: "/settings?tab=search#linkedin" });
    expect(LINKEDIN_SIGNED_OUT_NOTIFICATION).toEqual({ category: "problem", title: "LinkedIn needs you to sign in again", body: "Searches skip LinkedIn until you do.", url: "/settings?tab=search#linkedin" });
    expect(waitingTaskNotification("question", "Which CV should I use?", false)).toMatchObject({ title: "A question needs you", body: "Which CV should I use?", url: "/operator" });
    expect(waitingTaskNotification("search", "", false)).toMatchObject({ title: "A search needs you", body: "Open Operator to continue it.", url: "/operator" });
    expect(failedTaskNotification("cv_tailor", "The CV to tailor no longer exists").title).toBe("CV changes could not be prepared");
  });

  it("keeps text to one short line", () => {
    expect(clip("a  b\n c", 20)).toBe("a b c");
    expect(clip("word ".repeat(40), 30).length).toBeLessThanOrEqual(30);
    expect(firstLine("\n\n> quoted *text*")).toBe("quoted text");
    expect(firstLine("- Timed out with ERR_CONNECTION_RESET on __main__ and `snake_case_id`")).toBe("Timed out with ERR_CONNECTION_RESET on main and snake_case_id");
    expect(firstLine("_New_ role at **Northstar**, see `__init__`")).toBe("New role at Northstar, see __init__");
    expect(firstLine("Saw ERR__CONNECTION__RESET and snake_case_name")).toBe("Saw ERR__CONNECTION__RESET and snake_case_name");
  });
});

describe("who receives what", () => {
  const some = { ...off, highFitJobs: true, automationFailures: true };
  it("follows the switches on an everything device", () => {
    expect(deviceReceives("all", "high_fit", some)).toBe(true);
    expect(deviceReceives("all", "summary", some)).toBe(false);
    expect(deviceReceives("all", "problem", some)).toBe(true);
    expect(deviceReceives("all", "problem", off)).toBe(false);
  });

  it("gives a problems-only device problems alone, even with that switch off", () => {
    expect(deviceReceives("problems", "high_fit", some)).toBe(false);
    expect(deviceReceives("problems", "answer", { ...some, requestAnswered: true })).toBe(false);
    expect(deviceReceives("problems", "problem", off)).toBe(true);
  });

  it("never sends a summary that is still waiting for its scores", () => {
    expect(deviceReceives("all", "search", { ...some, dailySummary: true })).toBe(false);
  });
});

describe("delivery rounds", () => {
  const now = new Date("2030-01-01T00:00:00Z");
  it("retries only a device that failed for now, a little later", () => {
    const first = afterDelivery({ attempts: 0, deliveredTo: [] }, { delivered: ["phone"], transient: ["laptop"] }, now);
    expect(first).toEqual({ done: false, deliveredTo: ["phone"], retryTo: ["laptop"], attempts: 1, nextAttemptAt: new Date("2030-01-01T00:00:30Z") });
    const second = afterDelivery(first, { delivered: ["laptop"], transient: [] }, now);
    expect(second).toEqual({ done: true, deliveredTo: ["phone", "laptop"], retryTo: [], attempts: 2, nextAttemptAt: null });
  });

  it("gives up after the third attempt and finishes when nothing failed for now", () => {
    expect(afterDelivery({ attempts: 2, deliveredTo: [] }, { delivered: [], transient: ["laptop"] }, now).done).toBe(true);
    expect(afterDelivery({ attempts: 0, deliveredTo: [] }, { delivered: [], transient: [] }, now)).toMatchObject({ done: true, attempts: 1 });
  });
});

describe("devices owed a message", () => {
  const event = new Date("2030-01-01T12:00:00Z");
  const before = new Date("2030-01-01T11:00:00Z");
  const after = new Date("2030-01-01T13:00:00Z");
  const switches = { ...off, highFitJobs: true };
  const devices = [
    { id: "A", scope: "all", createdAt: before },
    { id: "B", scope: "all", createdAt: before },
    { id: "C", scope: "problems", createdAt: before },
    { id: "D", scope: "all", createdAt: after },
  ];
  const message = { category: "high_fit" as const, createdAt: event, attempts: 0, deliveredTo: [] as string[], retryTo: [] as string[] };

  it("first goes to every device that allows it and existed at the event", () => {
    expect(owedDevices(devices, message, switches).map((device) => device.id)).toEqual(["A", "B"]);
  });

  it("retries only the device that failed, even if another became eligible meanwhile", () => {
    const retry = { ...message, attempts: 1, deliveredTo: ["A"], retryTo: ["B"] };
    const widened = devices.map((device) => device.id === "C" ? { ...device, scope: "all" } : device);
    expect(owedDevices(widened, retry, switches).map((device) => device.id)).toEqual(["B"]);
    expect(owedDevices(widened, retry, { ...switches, highFitJobs: false })).toEqual([]);
  });
});
