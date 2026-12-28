import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/actions', () => ({ controlAgentTask: vi.fn(), resumeWorker: vi.fn() }));
vi.mock('@/components/save-form', () => ({ SaveForm: ({ label, buttonAriaLabel }: { label?: string; buttonAriaLabel?: string }) => React.createElement('button', { 'aria-label': buttonAriaLabel }, label ?? 'Save') }));
import { AgentTaskList } from '@/components/agent-task-list';
import { AssistantStatusRow } from '@/components/assistant-status-row';
import { QaList } from '@/components/qa-list';
import { stableJsonHash } from '@/lib/agent-task-contract';
import type { AgentTaskRecord } from '@/lib/agent-tasks';
import { computeAssistantStatus, homeAssistantStatus } from '@/lib/assistant-status';
import type { LinkedinCardState } from '@/lib/linkedin-connection-state';
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe('partial task UI temporary browser fixture', () => {
  it.each([[1, 'Past day'], [6, 'Past 6 days']] as const)('names the same %i-day daily window in the label and partial coverage', (days, header) => {
    const date = new Date('2026-09-14T10:00:00Z');
    const task = { id: '22222222-2222-4222-8222-222222222222', kind: 'search', executor: 'hermes', status: 'succeeded', attemptCount: 1, maxAttempts: 1, checkpoint: {}, result: { status: 'partial', summary: 'Durable gaps retained.', linkedin_coverage: { complete: false, phase: 'daily_1d', fresh: { scan_started_at: date.toISOString(), lookback_seconds_at_start: days * 86_400, lanes: [{ touched_in_run: true }, { touched_in_run: false }], pending_detail_count: 2 } } }, createdAt: date, updatedAt: date, availableAt: date, startedAt: date, completedAt: date, requestId: null, snapshotId: null, parentTaskId: null, resultHash: null, claimedBy: 'hermes-vps', leaseExpiresAt: null, scheduledFor: null, externalRef: null, lastError: null, dedupeKey: 'fixture', payload: {} } as AgentTaskRecord;
    const html = renderToStaticMarkup(<AgentTaskList tasks={[task]} timeZone="UTC" />);
    expect(html).toContain(days === 1 ? 'LinkedIn daily search: past day.' : 'LinkedIn search: past 6 days, since 8 Sept.');
    expect(html).toContain(`${header}: 1/2 lanes touched`);
  });

  it('renders v2 compact coverage counts', () => {
    const date = new Date('2026-09-14T10:00:00Z');
    const task = { id: '22222222-2222-4222-8222-222222222222', kind: 'search', executor: 'hermes', status: 'succeeded', attemptCount: 1, maxAttempts: 1, checkpoint: {}, result: { status: 'partial', summary: 'Durable gaps retained.', linkedin_coverage: { complete: false, fresh: { lanes: [{ touched_in_run: true }, { touched_in_run: false }], pending_detail_count: 2, backlog_pending_detail_count: 7 }, backfill: { lanes: [{ touched_in_run: false }], pending_detail_count: 5, backlog_pending_detail_count: 0 } } }, createdAt: date, updatedAt: date, availableAt: date, startedAt: date, completedAt: date, requestId: null, snapshotId: null, parentTaskId: null, resultHash: null, claimedBy: 'hermes-vps', leaseExpiresAt: null, scheduledFor: null, externalRef: null, lastError: null, dedupeKey: 'fixture', payload: {} } as AgentTaskRecord;
    const html = renderToStaticMarkup(<AgentTaskList tasks={[task]} timeZone="Europe/Prague" />);
    expect(html).toContain('Partial');
    expect(html).toContain('LinkedIn coverage is incomplete.');
    expect(html).toContain('Fresh: 1/2 lanes touched · 1 untouched · 2 details pending · 7 earlier pending');
    expect(html).toContain('Backfill: 0/1 lanes touched · 1 untouched · 5 details pending');
  });

  it('shows each LinkedIn reading of a search, and names the first pass by its real length', () => {
    const date = new Date('2026-12-20T10:00:00Z');
    const id = '33333333-3333-4333-8333-333333333333';
    const track = { lanes: [{ touched_in_run: true }, { touched_in_run: false }], pending_detail_count: 3, backlog_pending_detail_count: 0 };
    const task = { id, kind: 'search', executor: 'codex', status: 'succeeded', attemptCount: 2, maxAttempts: 3, checkpoint: {}, result: { status: 'partial', summary: 'Synthetic result.', linkedin_coverage: { complete: false, phase: 'bootstrap_30d', backfill: { ...track, lookback_seconds_at_start: 14 * 86_400 }, fresh: { ...track, pending_detail_count: 1 } } }, createdAt: date, updatedAt: date, availableAt: date, startedAt: date, completedAt: date, requestId: null, snapshotId: null, parentTaskId: null, resultHash: null, claimedBy: 'synthetic-worker', leaseExpiresAt: null, scheduledFor: null, externalRef: null, lastError: null, dedupeKey: 'fixture-readings', payload: {} } as AgentTaskRecord;
    const readings = { [id]: [
      { attempt: 1, resultPages: 1, jobPages: 0, seconds: 42, trafficMb: 1.2, costUsd: 0.02 },
      { attempt: 2, resultPages: null, jobPages: null, seconds: null, trafficMb: null, costUsd: null },
    ] };
    const html = renderToStaticMarkup(<AgentTaskList tasks={[task]} timeZone="UTC" linkedinReadings={readings} />);
    // A task that was taken up again keeps the reading of its earlier attempt on show.
    expect(html).toContain('LinkedIn reading (attempt 1): 1 result page, 0 job pages, under 1 min, 1.2 MB, $0.02.');
    expect(html).toContain('LinkedIn reading (attempt 2): no report from the worker; counted as its whole allowance.');
    // The first pass is named by the days it covers, and its early look for new roles is listed beside it.
    expect(html).toContain('Initial search, past 14 days: 1/2 lanes touched · 1 untouched · 3 details pending');
    expect(html).toContain('New roles: 1/2 lanes touched · 1 untouched · 1 details pending');
    expect(html).not.toContain('Initial 30 days');
    // One reading needs no attempt number; a search with none shows no line.
    const one = renderToStaticMarkup(<AgentTaskList tasks={[task]} timeZone="UTC" linkedinReadings={{ [id]: readings[id].slice(0, 1) }} />);
    expect(one).toContain('LinkedIn reading: 1 result page, 0 job pages, under 1 min, 1.2 MB, $0.02.');
    expect(renderToStaticMarkup(<AgentTaskList tasks={[task]} timeZone="UTC" />)).not.toContain('LinkedIn reading');
  });

  it('offers no retry for a search review task once its review is closed', () => {
    const date = new Date('2026-12-20T09:00:00Z');
    const taskId = '77777777-7777-4777-8777-777777777777';
    const task = { id: taskId, kind: 'search_review', executor: 'codex', status: 'cancelled', attemptCount: 1, maxAttempts: 3,
      checkpoint: {}, result: null, createdAt: date, updatedAt: date, availableAt: date, startedAt: date, completedAt: date,
      requestId: null, snapshotId: null, parentTaskId: null, resultHash: null, claimedBy: null, leaseExpiresAt: null, scheduledFor: null,
      externalRef: null, lastError: 'Search review dismissed', dedupeKey: 'search-review:fixture:questions', payload: {} } as AgentTaskRecord;
    // Dismissing a review cancels its task; the server refuses to retry it.
    expect(renderToStaticMarkup(<AgentTaskList tasks={[task]} timeZone="UTC" closedReviewTaskIds={[taskId]} />)).not.toContain('Retry');
    // A review still waiting on this task (for example after the owner cancelled the run) keeps Retry.
    expect(renderToStaticMarkup(<AgentTaskList tasks={[task]} timeZone="UTC" />)).toContain('Retry');
  });

  it('hides retry for a superseded task but keeps it for an ordinary cancellation', () => {
    const date = new Date('2026-09-15T15:04:53Z');
    const taskId = '686c3a29-586d-4722-a15f-6ff7a503dad5';
    const receipt = { taskId, session: { id: '7052e562-e0d0-4682-b623-a6dc4f52cb29', status: 'stopped' } };
    const base = { id: taskId, kind: 'search', executor: 'hermes', status: 'cancelled', attemptCount: 1, maxAttempts: 3,
      checkpoint: {}, result: null, createdAt: date, updatedAt: date, availableAt: date, startedAt: date, completedAt: date,
      requestId: null, snapshotId: null, parentTaskId: null, resultHash: null, claimedBy: null, leaseExpiresAt: null,
      scheduledFor: null, externalRef: null, lastError: 'Cancelled', dedupeKey: 'fixture-cancelled', payload: {} } as AgentTaskRecord;
    const ordinary = renderToStaticMarkup(<AgentTaskList tasks={[base]} timeZone="Europe/Prague" />);
    expect(ordinary).toContain('Retry');
    // What the person stopped themselves is no failure; a task stopped for another reason still shows it as one.
    const reason = (lastError: string, status = 'cancelled') => renderToStaticMarkup(<AgentTaskList tasks={[{ ...base, status, lastError } as AgentTaskRecord]} timeZone="Europe/Prague" />).match(/<p class="([^"]*)">([^<]*(?:Cancelled|dismissed|closed|LinkedIn)[^<]*)<\/p>/)?.slice(1);
    for (const own of ['Cancelled from Job Seeker', 'Cancelled', 'Cancelled the LinkedIn sign-in']) expect(reason(own)).toEqual(['small muted', 'Cancelled by you']);
    expect(reason('Search review dismissed')).toEqual(['small muted', 'Search review dismissed']);
    expect(reason('The LinkedIn sign-in window closed')).toEqual(['error small', 'The LinkedIn sign-in window closed']);
    expect(reason('Cancelled', 'failed')).toEqual(['error small', 'Cancelled']);

    const recovery = { schemaVersion: 1, kind: 'linkedin_browser_receipt_recovery', action: 'supersede',
      planHash: 'a'.repeat(64), receiptHash: '', supersedeReason: 'Superseded by approved Prague-filtered discovery', receipt };
    recovery.receiptHash = stableJsonHash(receipt);
    const superseded = renderToStaticMarkup(<AgentTaskList tasks={[{
      ...base,
      checkpoint: { linkedinBrowserReceiptRecoveries: [recovery] },
    }]} timeZone="Europe/Prague" />);
    expect(superseded).not.toContain('Retry');

    const requestId = '7a7a7a7a-0000-4000-8000-000000000001';
    const dismissed = renderToStaticMarkup(<AgentTaskList tasks={[{ ...base, requestId }]} dismissedRequestIds={[requestId]} timeZone="Europe/Prague" />);
    expect(dismissed).toContain('Request dismissed');
    expect(dismissed).not.toContain('Retry');
  });

  it('shows a paused worker, its held task and why queued work waits', () => {
    const date = new Date('2026-11-24T08:20:00Z');
    const base = { kind: 'question', executor: 'codex', attemptCount: 1, maxAttempts: 3, result: null, createdAt: date, updatedAt: date,
      availableAt: date, startedAt: date, completedAt: null, requestId: null, snapshotId: null, parentTaskId: null, resultHash: null,
      claimedBy: null, leaseExpiresAt: null, scheduledFor: null, externalRef: null, lastError: null, payload: {} };
    const held = { ...base, id: '11111111-1111-4111-8111-111111111111', status: 'waiting_for_user', dedupeKey: 'held',
      checkpoint: { message: 'Codex stopped because the ChatGPT subscription usage limit was reached.',
        worker_run: { executor: 'codex', codex_cli_version: '0.171.0', model: 'gpt-6.2-sol', reasoning_effort: 'medium', elapsed_seconds: 2.4,
          usage: { input_tokens: 1200, output_tokens: 34 }, failure_category: 'usage_limit' } } } as AgentTaskRecord;
    const queued = { ...base, id: '22222222-1111-4111-8111-111111111111', status: 'queued', attemptCount: 0, dedupeKey: 'queued', checkpoint: {} } as AgentTaskRecord;
    const html = renderToStaticMarkup(<AgentTaskList tasks={[queued, held]} timeZone="Europe/London" workerPauses={[{
      workerId: 'worker-main', executor: 'codex', reason: 'usage_limit', taskId: held.id, pausedAt: date,
    }]} heldExecutors={['codex']} />);
    expect(html).toContain('Codex worker');
    expect(html).toContain('Subscription usage limit reached');
    expect(html).toContain('Resume worker');
    expect(html).toContain(`href="#task-${held.id}"`);
    expect(html).toContain('Waiting until the paused Codex worker is resumed.');
    expect(html).toContain('Codex 0.171.0 · gpt-6.2-sol · medium effort · 2 s · 1,234 tokens · stopped: Usage limit');
    expect(html).toContain('Queued tasks wait');

    // With another Codex worker still available, only the paused one stops.
    const shared = renderToStaticMarkup(<AgentTaskList tasks={[queued, held]} timeZone="Europe/London" workerPauses={[{
      workerId: 'worker-main', executor: 'codex', reason: 'usage_limit', taskId: held.id, pausedAt: date,
    }]} heldExecutors={[]} />);
    expect(shared).toContain('Other Codex workers keep working');
    expect(shared).not.toContain('Queued tasks wait');
    expect(shared).not.toContain('Waiting until the paused Codex worker is resumed.');
    expect(shared).toContain('worker-main');
    expect(shared).toContain('aria-label="Resume worker worker-main"');

    // A pause left for an executor with no registered worker does not promise that resuming helps.
    const unregistered = renderToStaticMarkup(<AgentTaskList tasks={[queued, held]} timeZone="Europe/London" workerPauses={[{
      workerId: 'worker-main', executor: 'codex', reason: 'usage_limit', taskId: held.id, pausedAt: date,
    }]} heldExecutors={[]} registeredExecutors={['api']} />);
    expect(unregistered).toContain('No Codex worker is registered');
    expect(unregistered).not.toContain('Waiting until the paused Codex worker is resumed.');

    // When an unpaused sibling exists but is offline, queued tasks note that either resuming
    // the paused worker or the sibling returning can unblock them.
    const offlineSibling = renderToStaticMarkup(<AgentTaskList tasks={[queued, held]} timeZone="Europe/London" workerPauses={[{
      workerId: 'worker-main', executor: 'codex', reason: 'usage_limit', taskId: held.id, pausedAt: date,
    }]} heldExecutors={['codex']} offlineSiblingExecutors={['codex']} />);
    expect(offlineSibling).toContain('Queued tasks wait');
    expect(offlineSibling).not.toContain('Other Codex workers keep working');
    expect(offlineSibling).toContain('Waiting until the paused Codex worker is resumed or another Codex worker comes back online.');
  });

  it('shows an interrupted task with expired lease and names the worker on queued tasks', () => {
    const date = new Date('2026-11-24T14:02:00Z');
    const interrupted = {
      id: '33333333-1111-4111-8111-111111111111', kind: 'question', executor: 'codex', status: 'running',
      attemptCount: 1, maxAttempts: 3, checkpoint: {}, result: null, createdAt: date, updatedAt: date,
      availableAt: date, startedAt: date, completedAt: null, requestId: null, snapshotId: null, parentTaskId: null,
      resultHash: null, claimedBy: 'codex-vps', leaseExpiresAt: new Date('2026-11-24T14:04:00Z'),
      scheduledFor: null, externalRef: null, lastError: null, dedupeKey: 'interrupted', payload: {},
    } as AgentTaskRecord;
    const queued = {
      ...interrupted, id: '44444444-1111-4111-8111-111111111111', status: 'queued', attemptCount: 0,
      claimedBy: null, leaseExpiresAt: null, dedupeKey: 'queued-codex',
    } as AgentTaskRecord;

    const html = renderToStaticMarkup(
      <AgentTaskList tasks={[interrupted, queued]} timeZone="Europe/London" interruptedTaskIds={[interrupted.id]} />,
    );
    expect(html).toContain('Interrupted');
    expect(html).toContain('The Codex worker stopped during this task. It runs again when the worker is back.');
    expect(html).not.toContain('Lease until');
    expect(html).toContain('Waiting for the Codex worker.');

    const seen = renderToStaticMarkup(<AgentTaskList tasks={[queued]} timeZone="Europe/London" seenTaskIds={[queued.id]} />);
    expect(seen).toContain('The Codex worker is connected but has not taken this task.');
    expect(seen).not.toContain('Waiting for the Codex worker.');
  });

  it('names the role each LinkedIn evaluation is about', () => {
    const date = new Date('2026-11-24T14:02:00Z');
    const evaluation = {
      id: '77777777-1111-4111-8111-111111111111', kind: 'linkedin_evaluate', executor: 'codex', status: 'queued',
      attemptCount: 0, maxAttempts: 3, checkpoint: {}, result: null, createdAt: date, updatedAt: date,
      availableAt: date, startedAt: null, completedAt: null, requestId: null, snapshotId: '88888888-1111-4111-8111-111111111111', parentTaskId: null,
      resultHash: null, claimedBy: null, leaseExpiresAt: null, scheduledFor: null, externalRef: null, lastError: null, dedupeKey: 'evaluation', payload: {},
    } as AgentTaskRecord;
    const html = renderToStaticMarkup(<AgentTaskList tasks={[evaluation]} timeZone="Europe/London" evaluatedRoles={{ [evaluation.snapshotId!]: 'Design Manager · Fictional Studio' }} />);
    expect(html).toContain('Design Manager · Fictional Studio');
  });

  it('counts pending evaluations in the singular and the plural', () => {
    const date = new Date('2026-11-24T14:02:00Z');
    const parent = {
      id: '55555555-1111-4111-8111-111111111111', kind: 'search', executor: 'codex', status: 'succeeded',
      attemptCount: 1, maxAttempts: 3, checkpoint: {}, result: null, createdAt: date, updatedAt: date,
      availableAt: date, startedAt: date, completedAt: date, requestId: null, snapshotId: null, parentTaskId: null,
      resultHash: null, claimedBy: null, leaseExpiresAt: null, scheduledFor: null, externalRef: null, lastError: null,
      dedupeKey: 'parent', payload: {},
    } as unknown as AgentTaskRecord;
    const child = (id: string) => ({ ...parent, id: `${id}6666666-1111-4111-8111-111111111111`, kind: 'linkedin_evaluate', status: 'queued', parentTaskId: parent.id, dedupeKey: id }) as AgentTaskRecord;
    const text = (tasks: AgentTaskRecord[]) => renderToStaticMarkup(<AgentTaskList tasks={tasks} timeZone="Europe/London" />);
    expect(text([parent, child('1')])).toContain('1 evaluation pending · 0 complete');
    expect(text([parent, child('1'), child('2')])).toContain('2 evaluations pending · 0 complete');
  });

  it('renders AssistantStatusRow and QaList consistently across states', () => {
    const noneStatus = computeAssistantStatus({
      assistantLabel: 'Orbit',
      timeZone: 'Europe/London',
      now: new Date('2026-11-26T10:20:00Z'),
      chosenExecutors: [],
      registeredWorkers: [],
      workerContacts: [],
      workerPauses: [],
      runningTasks: [],
      waitingRequests: 2,
      lastSuccessfulSearchAt: null,
      schedule: { enabled: false, frequency: 'weekdays', time: '09:00', days: [], maxJobs: 15 },
      hasElapsedScheduleOccurrence: false,
    });
    expect(renderToStaticMarkup(<AssistantStatusRow status={noneStatus} href="/activity" variant="home" />)).toBe('');
    const signingIn = renderToStaticMarkup(<AssistantStatusRow {...homeAssistantStatus({ ...noneStatus, state: 'paused' }, 'ready')} variant="home" />);
    expect(signingIn).toContain('is waiting for your LinkedIn sign-in');
    expect(signingIn).toContain('href="/settings?tab=search#linkedin"');
    const activityNone = renderToStaticMarkup(<AssistantStatusRow status={noneStatus} variant="activity" />);
    expect(activityNone).toContain('No assistant connected');
    expect(activityNone).toContain('2 requests waiting');

    const offlineStatus = computeAssistantStatus({
      assistantLabel: 'Orbit',
      timeZone: 'Europe/London',
      now: new Date('2026-11-26T10:20:00Z'),
      chosenExecutors: ['codex'],
      registeredWorkers: [{ id: 'codex-1', executor: 'codex' }],
      workerContacts: [{ workerId: 'codex-1', executor: 'codex', lastSeenAt: new Date('2026-11-24T14:05:00Z') }],
      workerPauses: [],
      runningTasks: [],
      waitingRequests: 2,
      lastSuccessfulSearchAt: null,
      schedule: { enabled: false, frequency: 'weekdays', time: '09:00', days: [], maxJobs: 15 },
      hasElapsedScheduleOccurrence: false,
    });
    const homeOffline = renderToStaticMarkup(<AssistantStatusRow status={offlineStatus} href="/activity" variant="home" />);
    expect(homeOffline).toContain('Orbit is offline');
    expect(homeOffline).toContain('Last seen Tue 14:05 · 2 requests waiting');
    expect(homeOffline).toContain('href="/activity"');

    // Home's row opens the sign-in while one runs, and Activity while it does anything else.
    const working = (kind: 'linkedin_signin' | 'question', signinCard?: LinkedinCardState['kind']) => computeAssistantStatus({
      assistantLabel: 'Orbit',
      timeZone: 'Europe/London',
      now: new Date('2026-11-26T10:20:00Z'),
      chosenExecutors: ['codex'],
      registeredWorkers: [{ id: 'codex-1', executor: 'codex' }],
      workerContacts: [{ workerId: 'codex-1', executor: 'codex', lastSeenAt: new Date('2026-11-26T10:19:00Z') }],
      workerPauses: [],
      runningTasks: [{ id: 't1', kind, executor: 'codex', status: 'running', requestId: null, claimedBy: 'codex-1', leaseExpiresAt: new Date('2026-11-26T10:21:00Z'), startedAt: new Date('2026-11-26T10:18:00Z'), updatedAt: new Date('2026-11-26T10:18:00Z'), createdAt: new Date('2026-11-26T10:18:00Z') }],
      signinCard,
      waitingRequests: 0,
      lastSuccessfulSearchAt: null,
      schedule: { enabled: false, frequency: 'weekdays', time: '09:00', days: [], maxJobs: 15 },
      hasElapsedScheduleOccurrence: false,
    });
    const links = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map((link) => link[1].replaceAll('&amp;', '&'));
    // It says the same as the card in Settings: her turn only once the card has the sign-in link.
    for (const [card, title] of [
      [undefined, 'Orbit is opening LinkedIn sign-in'],
      ['opening', 'Orbit is opening LinkedIn sign-in'],
      ['ready', 'Orbit is waiting for your LinkedIn sign-in'],
      ['window_closed', 'Orbit is finishing LinkedIn sign-in'],
      ['connected', 'Orbit is finishing LinkedIn sign-in'],
    ] as const) {
      const homeSignIn = renderToStaticMarkup(<AssistantStatusRow status={working('linkedin_signin', card)} href="/activity" variant="home" />);
      expect(homeSignIn).toContain(title);
      expect(links(homeSignIn)).toEqual(['/settings?tab=search#linkedin']);
    }
    expect(links(renderToStaticMarkup(<AssistantStatusRow status={working('question')} href="/activity" variant="home" />))).toEqual(['/activity']);
    expect(links(renderToStaticMarkup(<AssistantStatusRow status={working('linkedin_signin', 'ready')} variant="activity" />))).toEqual([]);

    // Activity's row links the screen it names; on Home the whole row is already a link.
    const needsSource = { ...offlineStatus, state: 'ready' as const, title: 'Orbit needs a search source', meta: 'Switch one on in Operator → Setup' };
    expect(renderToStaticMarkup(<AssistantStatusRow status={needsSource} variant="activity" />)).toContain('Switch one on in <a class="link" href="/operator?tab=setup">Operator → Setup</a>');
    const homeNeedsSource = renderToStaticMarkup(<AssistantStatusRow status={needsSource} href="/activity" variant="home" />);
    expect(homeNeedsSource).toContain('Switch one on in Operator → Setup');
    expect(homeNeedsSource.match(/<a /g)).toHaveLength(1);

    const qaOffline = renderToStaticMarkup(
      <QaList
        requests={[{
          id: 'req-1', text: 'Which of my CV variants fits this best?', status: 'in_progress',
          responseMd: null, errorMd: null, createdAt: new Date('2026-11-26T10:00:00Z'), answeredAt: null,
        }]}
        assistantStatus={offlineStatus}
        interruptedRequestIds={['req-1']}
      />,
    );
    expect(qaOffline).toContain('Waiting · Orbit is offline');
  });
});
