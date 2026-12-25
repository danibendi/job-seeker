import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/actions', () => ({ controlAgentTask: vi.fn(), resumeWorker: vi.fn() }));
// Render the form's fields so the executor choices are visible.
vi.mock('@/components/save-form', () => ({ SaveForm: ({ children, label }: { children?: React.ReactNode; label?: string }) => React.createElement('form', null, children, React.createElement('button', null, label)) }));
import { AgentTaskList } from '@/components/agent-task-list';
import type { AgentTaskRecord } from '@/lib/agent-tasks';
(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe('assigning a queued task', () => {
  const date = new Date('2026-12-02T08:00:00Z');
  const queued = (kind: AgentTaskRecord['kind'], id: string) => ({
    id, kind, executor: 'unassigned', status: 'queued', attemptCount: 0, maxAttempts: 3, result: null, createdAt: date, updatedAt: date,
    availableAt: date, startedAt: null, completedAt: null, requestId: null, snapshotId: null, parentTaskId: null, resultHash: null,
    claimedBy: null, leaseExpiresAt: null, scheduledFor: null, externalRef: null, lastError: null, payload: {}, checkpoint: {}, dedupeKey: id,
  }) as AgentTaskRecord;
  const options = (html: string) => [...html.matchAll(/<option value="(\w+)"/g)].map((match) => match[1]);
  const fixed = (html: string) => [...html.matchAll(/name="executor" value="(\w+)"/g)].map((match) => match[1]);
  const review = queued('search_review', '33333333-3333-4333-8333-333333333333');
  const question = queued('question', '44444444-4444-4444-8444-444444444444');
  const render = (task: AgentTaskRecord) => renderToStaticMarkup(<AgentTaskList tasks={[task]} timeZone="UTC" />);

  afterEach(() => { vi.unstubAllEnvs(); });

  it('offers only Codex for a search review and every offered executor for other tasks', () => {
    vi.stubEnv('COMPASS_SELECTABLE_EXECUTORS', 'api,hermes,codex');
    const reviewHtml = render(review);
    expect(options(reviewHtml)).toEqual([]);
    expect(fixed(reviewHtml)).toEqual(['codex']);
    expect(reviewHtml).toContain('Assign to Codex');
    expect(options(render(question))).toEqual(['api', 'hermes', 'codex']);
  });

  it('offers a search review no executor when the installation does not offer Codex', () => {
    vi.stubEnv('COMPASS_SELECTABLE_EXECUTORS', 'hermes,api');
    const reviewHtml = render(review);
    expect(options(reviewHtml)).toEqual([]);
    expect(fixed(reviewHtml)).toEqual([]);
    expect(reviewHtml).toContain('A search review runs on Codex, which this installation does not offer.');
    expect(reviewHtml).not.toContain('Choose an executor below');
    expect(options(render(question))).toEqual(['hermes', 'api']);
  });

  it('never offers the direct API for a search that checks Watchlist sites, nor any change for a LinkedIn sign-in', () => {
    vi.stubEnv('COMPASS_SELECTABLE_EXECUTORS', 'api,hermes,codex');
    const search = (sources: string[]) => ({ ...queued('search', '55555555-5555-4555-8555-555555555555'), payload: { sources } }) as AgentTaskRecord;
    expect(options(render(search(['watchlist', 'public'])))).toEqual(['hermes', 'codex']);
    expect(options(render(search(['public'])))).toEqual(['api', 'hermes', 'codex']);
    const signin = { ...queued('linkedin_signin', '66666666-6666-4666-8666-666666666666'), executor: 'codex' } as AgentTaskRecord;
    const signinHtml = render(signin);
    expect(options(signinHtml)).toEqual([]);
    expect(fixed(signinHtml)).toEqual([]);
    expect(signinHtml).not.toContain('Assign');

    vi.stubEnv('COMPASS_SELECTABLE_EXECUTORS', 'api');
    const onlyApi = render(search(['watchlist']));
    expect(options(onlyApi)).toEqual([]);
    expect(fixed(onlyApi)).toEqual([]);
    expect(onlyApi).toContain('No assistant this installation offers can run this task.');
  });
});
