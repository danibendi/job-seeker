import { beforeEach, describe, expect, it, vi } from "vitest";

const scheduled = vi.fn();
const linkedin = vi.fn();
const recheck = vi.fn();

vi.mock("@/lib/agent-tasks", () => ({ runScheduledSearchTick: () => scheduled(), runLinkedinReadTick: () => linkedin() }));
vi.mock("@/lib/posting-checks", () => ({ schedulePostingRecheck: (...args: unknown[]) => recheck(...args) }));
vi.mock("@/lib/notifications", () => ({ scheduleNotificationDispatch: () => undefined }));
vi.mock("@/lib/worker-auth", () => ({ authenticateScheduler: () => true, workerError: (error: unknown) => { throw error; } }));
vi.mock("@/lib/worker-tasks", () => ({ publicAgentTask: (task: unknown) => task }));
vi.mock("@/lib/api-auth", () => ({ unauthorized: () => new Response(null, { status: 401 }) }));

async function tick() {
  const { POST } = await import("../src/app/api/worker/schedule/tick/route");
  const response = await POST(new Request("https://app.example/api/worker/schedule/tick", { method: "POST" }));
  return response.json();
}

describe("the scheduler's tick and the re-check of saved postings", () => {
  beforeEach(() => { scheduled.mockReset(); linkedin.mockReset(); recheck.mockReset(); });

  it("re-checks saved postings when LinkedIn is the only source, without releasing the planned reading early", async () => {
    // No ordinary scheduled search is queued for a LinkedIn-only installation.
    scheduled.mockResolvedValue({ due: true, created: false, coalesced: false });
    linkedin.mockResolvedValue({ state: "queued", created: true });
    expect(await tick()).toMatchObject({ due: true, created: false, linkedin: { state: "queued", created: true } });
    // No task is named: naming one would let it start before its drawn time.
    expect(recheck.mock.calls).toEqual([[]]);
  });

  it("re-checks once, for the scheduled search, when both are queued in the same tick", async () => {
    scheduled.mockResolvedValue({ due: true, created: true, coalesced: false, task: { id: "synthetic-task" } });
    linkedin.mockResolvedValue({ state: "queued", created: true });
    await tick();
    expect(recheck.mock.calls).toEqual([["synthetic-task"]]);
  });

  it("re-checks nothing when nothing was queued", async () => {
    scheduled.mockResolvedValue({ due: false, created: false, coalesced: false });
    for (const state of ["planned", "queued", "off", "not_connected"]) {
      linkedin.mockResolvedValue({ state, created: false });
      await tick();
    }
    expect(recheck).not.toHaveBeenCalled();
  });
});
