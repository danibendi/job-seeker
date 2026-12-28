import { describe, expect, it } from "vitest";
import {
  activityOffersResume,
  homeAssistantStatus,
  computeAssistantStatus,
  getMostRecentElapsedDueOccurrence,
  getNextScheduledSearch,
  interruptedRequestIdsFor,
  isInterruptedTask,
  requestsWithTakenTasks,
  resolveScheduledInstant,
  roleQuestionStatusLabel,
  taskWaitReason,
  type AssistantStatusInput,
} from "../src/lib/assistant-status";
import type { SearchSchedule } from "../src/lib/settings";

const WEEKDAYS_0900: SearchSchedule = {
  enabled: true,
  frequency: "weekdays",
  time: "09:00",
  days: [],
  maxJobs: 15,
};

function baseInput(overrides: Partial<AssistantStatusInput> = {}): AssistantStatusInput {
  // Thursday 26 Nov 2026, 10:20 Europe/London (UTC+0 in November)
  const now = new Date("2026-11-26T10:20:00Z");
  return {
    assistantLabel: "Orbit",
    timeZone: "Europe/London",
    now,
    chosenExecutors: ["codex", "codex"],
    registeredWorkers: [{ id: "codex-main", executor: "codex" }],
    workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:30Z") }],
    workerPauses: [],
    runningTasks: [],
    waitingRequests: 0,
    lastSuccessfulSearchAt: new Date("2026-11-26T09:01:00Z"),
    schedule: WEEKDAYS_0900,
    hasElapsedScheduleOccurrence: true,
    ...overrides,
  };
}

describe("assistant status derivation", () => {
  it("shows every LinkedIn sign-in phase on Home through a pause and keeps Resume in Activity", () => {
    const paused = computeAssistantStatus(baseInput({
      workerPauses: [{ workerId: "codex-main", executor: "codex", reason: "usage_limit", pausedAt: new Date("2026-11-26T09:40:00Z") }],
    }));
    expect(paused).toMatchObject({ state: "paused", resumable: true });
    for (const [phase, title] of [
      ["opening", "Orbit is opening LinkedIn sign-in"], ["ready", "Orbit is waiting for your LinkedIn sign-in"], ["finishing", "Orbit is finishing LinkedIn sign-in"],
    ] as const) {
      expect(homeAssistantStatus(paused, phase)).toMatchObject({
        status: { state: "working", title, meta: "Settings → Search" }, href: "/settings?tab=search#linkedin",
      });
      // Home says what the status says elsewhere while the same sign-in runs unpaused.
      const signinCard = phase === "finishing" ? "window_closed" : phase;
      const running = computeAssistantStatus(baseInput({ signinCard, runningTasks: [{
        id: "t-signin", kind: "linkedin_signin", executor: "codex", status: "running", requestId: null, claimedBy: "codex-main",
        leaseExpiresAt: new Date("2026-11-26T10:22:00Z"), startedAt: new Date("2026-11-26T10:18:00Z"),
        updatedAt: new Date("2026-11-26T10:18:00Z"), createdAt: new Date("2026-11-26T10:18:00Z"),
      }] }));
      expect(running.title).toBe(title);
    }
    expect(homeAssistantStatus(paused, null)).toEqual({ status: paused, href: "/activity" });
    expect(homeAssistantStatus(paused, "signed_out").status.state).toBe("paused");
  });

  it("reports ready with last successful search and next scheduled search", () => {
    const status = computeAssistantStatus(baseInput());
    expect(status).toMatchObject({
      state: "ready",
      tone: "good",
      title: "Orbit is ready",
      meta: "Last search today 09:01 · Next Fri 09:00",
      waitReason: null,
      tailoringWaitLabel: "CV tailoring waiting",
    });
  });

  const waitingSearch = { status: "queued", leaseExpiresAt: null };

  it("names a queued search in place of the last one", () => {
    expect(computeAssistantStatus(baseInput({ openSearches: [waitingSearch] }))).toMatchObject({ state: "ready", title: "Orbit is ready", meta: "Search queued · Next Fri 09:00" });
    expect(computeAssistantStatus(baseInput({ openSearches: [waitingSearch], hasElapsedScheduleOccurrence: false, lastSuccessfulSearchAt: null }))).toMatchObject({ state: "missed", meta: "Search queued" });
  });

  it("says a search runs while a worker holds it that is not among the chosen ones", () => {
    const at = (value: string) => new Date(`2026-11-26T${value}:00Z`);
    const held = { status: "running", leaseExpiresAt: at("10:21") };
    const task = { id: "t1", kind: "search" as const, executor: "codex" as const, requestId: null, ...held, startedAt: at("10:19"), updatedAt: at("10:19"), createdAt: at("10:19") };
    // Its worker was removed, or belongs to an executor no longer chosen.
    for (const runningTasks of [[{ ...task, claimedBy: "codex-removed" }], [{ ...task, executor: "hermes" as const, claimedBy: "hermes-1" }]]) {
      expect(computeAssistantStatus(baseInput({ runningTasks, openSearches: [held] }))).toMatchObject({ state: "ready", title: "Orbit is ready", meta: "Search running · Next Fri 09:00" });
    }
    // A worker took it after the running tasks were read; another search waits behind it.
    expect(computeAssistantStatus(baseInput({ noSearchSource: true, openSearches: [waitingSearch, held] }))).toMatchObject({ title: "Orbit is ready", meta: "Search running · No search source" });
    // Its worker stopped: it waits for another one.
    expect(computeAssistantStatus(baseInput({ openSearches: [{ ...held, leaseExpiresAt: at("10:20") }] }))).toMatchObject({ meta: "Search queued · Next Fri 09:00" });
  });

  it("asks for a search source while none is switched on, and names where", () => {
    const needsSource = { state: "ready", tone: "warn", title: "Orbit needs a search source", meta: "Switch one on in Operator → Setup", waitReason: null };
    expect(computeAssistantStatus(baseInput({ noSearchSource: true }))).toMatchObject(needsSource);
    expect(computeAssistantStatus(baseInput({ noSearchSource: true, lastSuccessfulSearchAt: null, schedule: { ...WEEKDAYS_0900, enabled: false } }))).toMatchObject(needsSource);
    // A scheduled search that did not start had no source to start with.
    expect(computeAssistantStatus(baseInput({ noSearchSource: true, hasElapsedScheduleOccurrence: false, lastSuccessfulSearchAt: null }))).toMatchObject(needsSource);
    // A search queued before the last source was switched off still runs.
    expect(computeAssistantStatus(baseInput({ noSearchSource: true, openSearches: [waitingSearch] }))).toMatchObject({ state: "ready", tone: "good", title: "Orbit is ready", meta: "Search queued · No search source" });
  });

  it("reports working for searching, answering a question, and scoring a role", () => {
    const now = new Date("2026-11-26T10:20:00Z");
    const taskBase = {
      id: "t-1",
      executor: "codex" as const,
      status: "running",
      requestId: "r-1",
      claimedBy: "codex-main",
      leaseExpiresAt: new Date("2026-11-26T10:22:00Z"),
      startedAt: new Date("2026-11-26T10:18:00Z"),
      updatedAt: new Date("2026-11-26T10:18:00Z"),
      createdAt: new Date("2026-11-26T10:18:00Z"),
    };

    const answering = computeAssistantStatus(baseInput({
      now,
      runningTasks: [{ ...taskBase, kind: "question" }],
      waitingRequests: 2,
    }));
    expect(answering).toMatchObject({
      state: "working",
      tone: "brand",
      title: "Orbit is answering a question",
      meta: "Started 10:18 · 1 more request waiting",
    });

    const searching = computeAssistantStatus(baseInput({
      now,
      runningTasks: [{ ...taskBase, kind: "search" }],
      waitingRequests: 1,
    }));
    expect(searching).toMatchObject({
      state: "working",
      tone: "brand",
      title: "Orbit is searching for roles",
      meta: "Started 10:18",
    });

    const scoring = computeAssistantStatus(baseInput({
      now,
      runningTasks: [{ ...taskBase, kind: "linkedin_evaluate", requestId: null }],
      waitingRequests: 0,
    }));
    expect(scoring).toMatchObject({
      state: "working",
      tone: "brand",
      title: "Orbit is scoring a role",
      meta: "Started 10:18",
    });
  });

  it("treats 15 minutes without contact as offline and wins over missed search and paused workers", () => {
    const now = new Date("2026-11-26T10:20:00Z");
    // 14m 59s is still online
    const stillOnline = computeAssistantStatus(baseInput({
      now,
      workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T10:05:01Z") }],
    }));
    expect(stillOnline.state).toBe("ready");

    // Exactly 15m is offline, even when a scheduled search was also missed
    const offline = computeAssistantStatus(baseInput({
      now,
      workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-24T14:05:00Z") }],
      waitingRequests: 2,
      lastSuccessfulSearchAt: new Date("2026-11-24T09:01:00Z"),
      hasElapsedScheduleOccurrence: false,
    }));
    expect(offline).toMatchObject({
      state: "offline",
      tone: "bad",
      title: "Orbit is offline",
      meta: "Last seen Tue 14:05 · 2 requests waiting",
      waitReason: "Orbit is offline",
      tailoringWaitLabel: "CV tailoring waiting · Orbit is offline",
    });

    // Multi-executor: least healthy executor wins (codex online, hermes offline -> offline)
    const mixed = computeAssistantStatus(baseInput({
      now,
      chosenExecutors: ["codex", "hermes"],
      registeredWorkers: [
        { id: "codex-main", executor: "codex" },
        { id: "hermes-eval", executor: "hermes" },
      ],
      workerContacts: [
        { workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:45Z") },
        { workerId: "hermes-eval", executor: "hermes", lastSeenAt: new Date("2026-11-26T09:00:00Z") },
      ],
    }));
    expect(mixed).toMatchObject({
      state: "offline",
      meta: "Last seen today 09:00",
    });

    // Redundant workers on the same executor: one offline worker does not mark the executor offline
    // or hide an active task running on the healthy sibling worker.
    const redundantOnlineWorking = computeAssistantStatus(baseInput({
      now,
      chosenExecutors: ["codex", "codex"],
      registeredWorkers: [
        { id: "codex-a", executor: "codex" },
        { id: "codex-b", executor: "codex" },
      ],
      workerContacts: [
        { workerId: "codex-a", executor: "codex", lastSeenAt: new Date("2026-11-26T09:00:00Z") },
        { workerId: "codex-b", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:45Z") },
      ],
      runningTasks: [{
        id: "t-redundant",
        kind: "search",
        executor: "codex",
        status: "running",
        requestId: "r-1",
        claimedBy: "codex-b",
        leaseExpiresAt: new Date("2026-11-26T10:22:00Z"),
        startedAt: new Date("2026-11-26T10:18:00Z"),
        updatedAt: new Date("2026-11-26T10:18:00Z"),
        createdAt: new Date("2026-11-26T10:18:00Z"),
      }],
    }));
    expect(redundantOnlineWorking).toMatchObject({
      state: "working",
      title: "Orbit is searching for roles",
    });

    // When all redundant workers for an executor are offline, report the most recent contact for that executor
    const allRedundantOffline = computeAssistantStatus(baseInput({
      now,
      chosenExecutors: ["codex", "codex"],
      registeredWorkers: [
        { id: "codex-a", executor: "codex" },
        { id: "codex-b", executor: "codex" },
      ],
      workerContacts: [
        { workerId: "codex-a", executor: "codex", lastSeenAt: new Date("2026-11-26T08:00:00Z") },
        { workerId: "codex-b", executor: "codex", lastSeenAt: new Date("2026-11-26T09:30:00Z") },
      ],
    }));
    expect(allRedundantOffline).toMatchObject({
      state: "offline",
      meta: "Last seen today 09:30",
    });
  });

  it("says whether Activity offers Resume, so a pause message can name the right page", () => {
    const now = new Date("2026-11-26T10:20:00Z");
    const seen = new Date("2026-11-26T10:19:30Z");
    const usagePause = { workerId: "codex-a", executor: "codex" as const, reason: "usage_limit", pausedAt: new Date("2026-11-26T09:40:00Z") };
    const one = { now, chosenExecutors: ["codex", "codex"] as const, registeredWorkers: [{ id: "codex-a", executor: "codex" as const }], workerContacts: [{ workerId: "codex-a", executor: "codex" as const, lastSeenAt: seen }] };
    expect(activityOffersResume({ ...one, workerPauses: [usagePause] })).toBe(true);
    expect(activityOffersResume({ ...one, workerPauses: [{ ...usagePause, reason: "login_required" }] })).toBe(false);
    // A second online worker keeps the work moving: Activity shows no pause and no Resume.
    const two = { ...one, registeredWorkers: [...one.registeredWorkers, { id: "codex-b", executor: "codex" as const }], workerContacts: [...one.workerContacts, { workerId: "codex-b", executor: "codex" as const, lastSeenAt: seen }] };
    expect(activityOffersResume({ ...two, workerPauses: [usagePause] })).toBe(false);
    // A paused worker whose executor runs neither searches nor evaluations is not on Activity at all.
    const other = { ...one, chosenExecutors: ["hermes", "hermes"] as const, registeredWorkers: [...one.registeredWorkers, { id: "hermes-a", executor: "hermes" as const }], workerContacts: [...one.workerContacts, { workerId: "hermes-a", executor: "hermes" as const, lastSeenAt: seen }] };
    expect(activityOffersResume({ ...other, workerPauses: [usagePause] })).toBe(false);
  });

  it("reports paused only when a configured executor has no usable unpaused worker", () => {
    const status = computeAssistantStatus(baseInput({
      workerPauses: [{
        workerId: "codex-main",
        executor: "codex",
        reason: "usage_limit",
        pausedAt: new Date("2026-11-26T09:40:00Z"),
      }],
      waitingRequests: 2,
    }));
    expect(status).toMatchObject({
      state: "paused",
      tone: "warn",
      title: "Orbit is paused",
      meta: "Usage limit reached · 2 requests waiting",
      waitReason: "Orbit is paused",
      tailoringWaitLabel: "CV tailoring waiting · Orbit is paused",
      resumable: true,
    });

    // A missing sign-in needs the operator, so the job seeker gets no Resume.
    const signIn = computeAssistantStatus(baseInput({
      workerPauses: [{ workerId: "codex-main", executor: "codex", reason: "login_required", pausedAt: new Date("2026-11-26T09:40:00Z") }],
    }));
    expect(signIn).toMatchObject({ state: "paused", resumable: false });

    // A usage limit on the search worker stays resumable when an offline
    // evaluation worker leads the headline.
    const mixed = computeAssistantStatus(baseInput({
      chosenExecutors: ["codex", "api"],
      registeredWorkers: [{ id: "codex-main", executor: "codex" }, { id: "api-1", executor: "api" }],
      workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:30Z") }],
      workerPauses: [{ workerId: "codex-main", executor: "codex", reason: "usage_limit", pausedAt: new Date("2026-11-26T09:40:00Z") }],
    }));
    expect(mixed).toMatchObject({ state: "offline", resumable: true });

    // An older sign-in pause on one worker must not hide a newer usage limit on its sibling.
    const siblings = computeAssistantStatus(baseInput({
      registeredWorkers: [{ id: "codex-a", executor: "codex" }, { id: "codex-b", executor: "codex" }],
      workerContacts: [
        { workerId: "codex-a", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:30Z") },
        { workerId: "codex-b", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:30Z") },
      ],
      workerPauses: [
        { workerId: "codex-a", executor: "codex", reason: "login_required", pausedAt: new Date("2026-11-26T09:00:00Z") },
        { workerId: "codex-b", executor: "codex", reason: "usage_limit", pausedAt: new Date("2026-11-26T09:40:00Z") },
      ],
    }));
    expect(siblings).toMatchObject({ state: "paused", meta: expect.stringContaining("Sign-in required"), resumable: true });

    // Another fresh unpaused worker for the same executor keeps the assistant available/working
    const now = new Date("2026-11-26T10:20:00Z");
    const redundantUnpaused = computeAssistantStatus(baseInput({
      now,
      chosenExecutors: ["codex", "codex"],
      registeredWorkers: [
        { id: "codex-a", executor: "codex" },
        { id: "codex-b", executor: "codex" },
      ],
      workerContacts: [
        { workerId: "codex-a", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:30Z") },
        { workerId: "codex-b", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:45Z") },
      ],
      workerPauses: [{
        workerId: "codex-a",
        executor: "codex",
        reason: "usage_limit",
        pausedAt: new Date("2026-11-26T09:40:00Z"),
      }],
      runningTasks: [{
        id: "t-sibling",
        kind: "question",
        executor: "codex",
        status: "running",
        requestId: "r-1",
        claimedBy: "codex-b",
        leaseExpiresAt: new Date("2026-11-26T10:22:00Z"),
        startedAt: new Date("2026-11-26T10:18:00Z"),
        updatedAt: new Date("2026-11-26T10:18:00Z"),
        createdAt: new Date("2026-11-26T10:18:00Z"),
      }],
    }));
    expect(redundantUnpaused).toMatchObject({
      state: "working",
      title: "Orbit is answering a question",
    });

    // If one sibling is paused and the other is offline, no usable worker remains -> paused
    const pausedWithOfflineSibling = computeAssistantStatus(baseInput({
      now,
      chosenExecutors: ["codex", "codex"],
      registeredWorkers: [
        { id: "codex-a", executor: "codex" },
        { id: "codex-b", executor: "codex" },
      ],
      workerContacts: [
        { workerId: "codex-a", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:30Z") },
        { workerId: "codex-b", executor: "codex", lastSeenAt: new Date("2026-11-26T09:00:00Z") },
      ],
      workerPauses: [{
        workerId: "codex-a",
        executor: "codex",
        reason: "usage_limit",
        pausedAt: new Date("2026-11-26T09:40:00Z"),
      }],
    }));
    expect(pausedWithOfflineSibling.state).toBe("paused");
  });

  it("reports a missed scheduled search after one hour, naming the weekday when not today", () => {
    // Today 09:59 (59m after 09:00) -> yesterday's occurrence ran, today is still in grace window -> ready
    const inGrace = computeAssistantStatus(baseInput({
      now: new Date("2026-11-26T09:59:00Z"),
      workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T09:58:30Z") }],
      lastSuccessfulSearchAt: new Date("2026-11-25T09:01:00Z"),
      hasElapsedScheduleOccurrence: true, // Wednesday's occurrence exists
    }));
    expect(inGrace.state).toBe("ready");

    // Today 10:00 (1 hour after 09:00) with no occurrence -> today's missed search headline
    const missedToday = computeAssistantStatus(baseInput({
      now: new Date("2026-11-26T10:00:00Z"),
      workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T09:59:30Z") }],
      lastSuccessfulSearchAt: new Date("2026-11-25T09:01:00Z"),
      hasElapsedScheduleOccurrence: false,
    }));
    expect(missedToday).toMatchObject({
      state: "missed",
      tone: "warn",
      title: "09:00 search didn’t start",
      meta: "Last search yesterday 09:01",
    });

    // Previous day missed (e.g. Thursday 08:30, Wednesday 09:00 didn't start) -> names the day ("Wed 09:00...")
    const missedYesterday = computeAssistantStatus(baseInput({
      now: new Date("2026-11-26T08:30:00Z"),
      workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T08:29:30Z") }],
      lastSuccessfulSearchAt: new Date("2026-11-24T09:01:00Z"),
      hasElapsedScheduleOccurrence: false,
    }));
    expect(missedYesterday).toMatchObject({
      state: "missed",
      tone: "warn",
      title: "Wed 09:00 search didn’t start",
      meta: "Last search Tue 09:01",
    });

    // Manual search completed after the missed time clears the missed headline
    const clearedByManual = computeAssistantStatus(baseInput({
      now: new Date("2026-11-26T10:30:00Z"),
      workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T10:29:30Z") }],
      lastSuccessfulSearchAt: new Date("2026-11-26T10:24:00Z"),
      hasElapsedScheduleOccurrence: false,
    }));
    expect(clearedByManual).toMatchObject({
      state: "ready",
      title: "Orbit is ready",
      meta: "Last search today 10:24 · Next Fri 09:00",
    });
  });

  it("reports no assistant connected when no worker matches chosen executors", () => {
    const none = computeAssistantStatus(baseInput({
      registeredWorkers: [],
      waitingRequests: 2,
    }));
    expect(none).toMatchObject({
      state: "none",
      tone: "neutral",
      title: "No assistant connected",
      meta: "2 requests waiting",
      waitReason: "no assistant connected",
      tailoringWaitLabel: "CV tailoring waiting · no assistant",
    });

    // Registered worker for a different executor than chosen in Settings -> Schedule
    const mismatch = computeAssistantStatus(baseInput({
      chosenExecutors: ["codex", "unassigned"],
      registeredWorkers: [{ id: "hermes-1", executor: "hermes" }],
    }));
    expect(mismatch.state).toBe("none");

    // Partial coverage: one configured executor has an online worker, another lacks any worker
    const partial = computeAssistantStatus(baseInput({
      chosenExecutors: ["codex", "hermes"],
      executorAssignments: { search: "codex", evaluation: "hermes" },
      registeredWorkers: [{ id: "hermes-1", executor: "hermes" }],
      workerContacts: [{ workerId: "hermes-1", executor: "hermes", lastSeenAt: new Date("2026-11-26T10:19:30Z") }],
      waitingRequests: 2,
    }));
    expect(partial).toMatchObject({
      state: "incomplete",
      tone: "warn",
      title: "No Codex worker connected",
      meta: "Assigned to searches and questions · 2 requests waiting",
      waitReason: "no Codex worker connected",
      tailoringWaitLabel: "CV tailoring waiting · no Codex worker",
    });

    // Offline connected worker still wins over missing worker for another executor
    const partialOffline = computeAssistantStatus(baseInput({
      chosenExecutors: ["codex", "hermes"],
      executorAssignments: { search: "codex", evaluation: "hermes" },
      registeredWorkers: [{ id: "hermes-1", executor: "hermes" }],
      workerContacts: [{ workerId: "hermes-1", executor: "hermes", lastSeenAt: new Date("2026-11-26T09:00:00Z") }],
    }));
    expect(partialOffline.state).toBe("offline");
  });

  it("treats running tasks with expired leases as interrupted, not working", () => {
    const now = new Date("2026-11-26T10:25:00Z");
    const expiredTask = {
      id: "t-exp",
      kind: "question" as const,
      executor: "codex" as const,
      status: "running",
      requestId: "req-1",
      claimedBy: "codex-main",
      leaseExpiresAt: new Date("2026-11-26T10:22:00Z"),
      startedAt: new Date("2026-11-26T10:20:00Z"),
      updatedAt: new Date("2026-11-26T10:20:00Z"),
      createdAt: new Date("2026-11-26T10:20:00Z"),
    };

    expect(isInterruptedTask(expiredTask, now)).toBe(true);
    expect(interruptedRequestIdsFor([{ id: "req-1", status: "in_progress" }], [expiredTask], now)).toEqual(["req-1"]);

    // Worker stopped 3 minutes ago (< 15 min offline), lease expired -> not "working" anymore
    const status = computeAssistantStatus(baseInput({
      now,
      workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T10:22:00Z") }],
      runningTasks: [expiredTask],
      waitingRequests: 1,
    }));
    expect(status.state).toBe("ready");

    // Role question label flips from "Orbit is working on it" to "Waiting" once lease expires
    expect(roleQuestionStatusLabel({ id: "req-1", status: "in_progress", errorMd: null }, status, new Set(["req-1"]))).toBe("Waiting");

    // Once worker is offline, role question label explains why
    const offlineStatus = computeAssistantStatus(baseInput({
      now: new Date("2026-11-26T10:40:00Z"),
      workerContacts: [{ workerId: "codex-main", executor: "codex", lastSeenAt: new Date("2026-11-26T10:22:00Z") }],
      runningTasks: [expiredTask],
      waitingRequests: 1,
    }));
    expect(roleQuestionStatusLabel({ id: "req-1", status: "in_progress", errorMd: null }, offlineStatus, new Set(["req-1"]))).toBe("Waiting · Orbit is offline");
  });

  it("shows a question as in progress when a worker took its task just after the question was read", () => {
    const now = new Date("2026-11-26T10:20:00Z");
    const open = { id: "req-1", status: "open", errorMd: null };
    const label = (task: { status: string; leaseExpiresAt: Date | null }) => {
      const [request] = requestsWithTakenTasks([open], [{ requestId: "req-1", ...task }], now);
      return roleQuestionStatusLabel(request, computeAssistantStatus(baseInput()), new Set(), { "req-1": "Orbit stopped before finishing" });
    };
    expect(label({ status: "running", leaseExpiresAt: new Date("2026-11-26T10:21:00Z") })).toBe("Orbit is working on it");
    // Its worker stopped, or none has taken it: still waiting.
    expect(label({ status: "running", leaseExpiresAt: now })).toBe("Waiting · Orbit stopped before finishing");
    expect(label({ status: "queued", leaseExpiresAt: null })).toBe("Waiting · Orbit stopped before finishing");
    // Only an open question changes, and only by its own task.
    const others = [{ id: "req-1", status: "answered" }, { id: "req-2", status: "open" }];
    expect(requestsWithTakenTasks(others, [{ requestId: "req-1", status: "running", leaseExpiresAt: null }], now)).toEqual(others);
  });

  it("shows a waiting question's own reason before the assistant's general one", () => {
    const ready = computeAssistantStatus(baseInput());
    const question = { id: "req-1", status: "open", errorMd: null };
    expect(roleQuestionStatusLabel(question, ready, new Set(), { "req-1": "Orbit is connected but hasn’t taken it" })).toBe("Waiting · Orbit is connected but hasn’t taken it");
    expect(roleQuestionStatusLabel(question, ready, new Set(), { "req-2": "Orbit is offline" })).toBe("Waiting");
  });

  it("tells a task the person cancelled apart from one that failed", () => {
    const status = computeAssistantStatus(baseInput());
    const label = (errorMd: string | null) => roleQuestionStatusLabel({ id: "req-1", status: "failed", errorMd }, status, new Set());
    expect(label("Cancelled from Job Seeker")).toBe("Cancelled by you");
    expect(label("Cancelled")).toBe("Cancelled by you");
    expect(label("Worker lease expired")).toBe("Failed · Worker lease expired");
    expect(label(null)).toBe("Failed · no details");
  });

  it("says what a queued task waits for, from its own executor", () => {
    const now = new Date("2026-11-26T10:20:00Z");
    const online = { workerId: "codex-1", executor: "codex", lastSeenAt: new Date("2026-11-26T10:19:00Z") } as const;
    const task = { executor: "codex", status: "queued", availableAt: new Date("2026-11-26T10:19:30Z"), updatedAt: new Date("2026-11-26T10:19:30Z") } as const;
    const wait = (overrides: Partial<Parameters<typeof taskWaitReason>[0]> = {}) => taskWaitReason({
      task, assistantLabel: "Orbit", registeredWorkers: [{ id: "codex-1", executor: "codex" }],
      workerContacts: [online], workerPauses: [], now, ...overrides,
    });
    expect(wait({ registeredWorkers: [] })).toEqual({ reason: "no assistant connected", blocked: true });
    expect(wait({ task: { ...task, executor: "unassigned" } })).toEqual({ reason: "no assistant chosen", blocked: true });
    expect(wait({ task: { ...task, executor: "hermes" } })).toEqual({ reason: "no Hermes worker connected", blocked: true });
    expect(wait({ workerPauses: [{ workerId: "codex-1" }] })).toEqual({ reason: "Orbit is paused", blocked: true });
    // Online, but not in contact since the task was queued.
    expect(wait({ workerPauses: [{ workerId: "hermes-1" }] })).toEqual({ reason: "Orbit hasn’t started it yet", blocked: false });
    expect(wait({ workerContacts: [{ ...online, lastSeenAt: new Date("2026-11-26T10:00:00Z") }] })).toEqual({ reason: "Orbit is offline", blocked: true });
    // A paused worker that then went away is offline, as the status card says.
    expect(wait({ workerPauses: [{ workerId: "codex-1" }], workerContacts: [{ ...online, lastSeenAt: new Date("2026-11-26T10:00:00Z") }] })).toEqual({ reason: "Orbit is offline", blocked: true });

    // In contact since then and still queued: say what was seen, not why.
    const seen = { reason: "Orbit is connected but hasn’t taken it", blocked: false };
    const early = new Date("2026-11-26T10:10:00Z");
    expect(wait({ task: { ...task, availableAt: early, updatedAt: early } })).toEqual(seen);
    // Not before the task could be taken, or was given to this executor.
    const notYet = { reason: "Orbit hasn’t started it yet", blocked: false };
    expect(wait({ task: { ...task, updatedAt: early } })).toEqual(notYet);
    expect(wait({ task: { ...task, availableAt: early } })).toEqual(notYet);
    // Another executor's worker, or one this installation no longer lists, says nothing about it.
    expect(wait({ task: { ...task, availableAt: early, updatedAt: early }, workerContacts: [{ ...online, lastSeenAt: new Date("2026-11-26T10:09:00Z") }, { ...online, workerId: "codex-old" }, { ...online, workerId: "hermes-1", executor: "hermes" }] })).toEqual(notYet);
    // Nor does a paused worker's contact, while another one could still take it.
    const twoWorkers = { registeredWorkers: [{ id: "codex-1", executor: "codex" }, { id: "codex-2", executor: "codex" }], workerPauses: [{ workerId: "codex-1" }] } as const;
    expect(wait({ ...twoWorkers, task: { ...task, availableAt: early, updatedAt: early }, workerContacts: [online, { ...online, workerId: "codex-2", lastSeenAt: new Date("2026-11-26T10:09:00Z") }] })).toEqual(notYet);
    expect(wait({ ...twoWorkers, task: { ...task, availableAt: early, updatedAt: early }, workerContacts: [online, { ...online, workerId: "codex-2" }] })).toEqual(seen);
    // Taken once, by a worker that stopped.
    expect(wait({ task: { ...task, status: "running", availableAt: early, updatedAt: early } })).toEqual({ reason: "Orbit stopped before finishing", blocked: false });
  });

  it("handles schedule lookup across weekends and DST transitions without throwing", () => {
    // Saturday 11:00 -> most recent elapsed weekday due time is Friday 09:00; next is Monday 09:00
    const saturday = new Date("2026-11-28T11:00:00Z");
    const due = getMostRecentElapsedDueOccurrence(WEEKDAYS_0900, "Europe/London", saturday);
    expect(due?.localDate).toBe("2026-11-27");
    expect(due?.weekday).toBe("Fri");

    const next = getNextScheduledSearch(WEEKDAYS_0900, "Europe/London", saturday);
    expect(next?.localDate).toBe("2026-11-30");
    expect(next?.weekday).toBe("Mon");

    // DST spring-forward gap in Europe/Prague (2026-03-29 02:30 doesn't exist; clocks jump 02:00 -> 03:00)
    const gap = resolveScheduledInstant("2026-03-29", "02:30", "Europe/Prague");
    expect(Number.isFinite(gap.getTime())).toBe(true);
    expect(gap.toISOString()).toBe("2026-03-29T01:00:00.000Z");

    // DST autumn fold in Europe/Prague (2026-10-25 02:30 occurs twice; first is CEST = 00:30Z)
    const fold = resolveScheduledInstant("2026-10-25", "02:30", "Europe/Prague");
    expect(fold.toISOString()).toBe("2026-10-25T00:30:00.000Z");

    // Non-one-hour DST autumn fold in Australia/Lord_Howe (30-minute fold on 2026-04-05 01:45;
    // occurs at 2026-04-04T14:45Z and 2026-04-04T15:15Z -> must pick earlier 14:45Z)
    const lordHoweFold = resolveScheduledInstant("2026-04-05", "01:45", "Australia/Lord_Howe");
    expect(lordHoweFold.toISOString()).toBe("2026-04-04T14:45:00.000Z");
  });
});
