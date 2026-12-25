import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/actions', () => ({ controlAgentTask: vi.fn(), resumeWorker: vi.fn() }));
// Render the form's fields so the executor choices are visible.
vi.mock('@/components/save-form', () => ({ SaveForm: ({ children, label }: { children?: React.ReactNode; label?: string }) => React.createElement('form', null, children, React.createElement('button', null, label)) }));
import { AgentTaskList } from '@/components/agent-task-list';
import type { AgentTaskRecord } from '@/lib/agent-tasks';
import { assignableExecutors, directApiCanRunSearch, isPublicOnlySources } from '@/lib/executor-options';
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

  it('offers the direct API only for a public-only search, and no change for a LinkedIn sign-in', () => {
    vi.stubEnv('COMPASS_SELECTABLE_EXECUTORS', 'api,hermes,codex');
    const search = (sources: string[]) => ({ ...queued('search', '55555555-5555-4555-8555-555555555555'), payload: { sources } }) as AgentTaskRecord;
    expect(options(render(search(['watchlist', 'public'])))).toEqual(['hermes', 'codex']);
    expect(options(render(search(['public'])))).toEqual(['api', 'hermes', 'codex']);
    // The direct API cannot read LinkedIn either, alone or beside public search.
    expect(options(render(search(['linkedin'])))).toEqual(['hermes', 'codex']);
    expect(options(render(search(['public', 'linkedin'])))).toEqual(['hermes', 'codex']);
    expect(options(render(search(['watchlist', 'public', 'linkedin'])))).toEqual(['hermes', 'codex']);
    // A search that ran without LinkedIn while the owner was signed out still asked for it:
    // its next claim reads LinkedIn again, so a retry is not offered the direct API.
    const retried = { ...queued('search', '77777777-7777-4777-8777-777777777777'), payload: { sources: ['public'], requestedSources: ['public', 'linkedin'], linkedinSkipped: 'signed_out' } } as AgentTaskRecord;
    expect(options(render(retried))).toEqual(['hermes', 'codex']);
    expect(assignableExecutors(retried, ['api'])).toEqual([]);
    // The worker receives `sources`, so that list must be public-only as well as the one asked for.
    expect(assignableExecutors({ kind: 'search', payload: { sources: ['watchlist'], requestedSources: ['public'] } }, ['api', 'codex'])).toEqual(['codex']);
    expect(assignableExecutors({ kind: 'search', payload: { sources: ['public'], requestedSources: ['public'] } }, ['api', 'codex'])).toEqual(['api', 'codex']);
    // A search that names no source cannot be shown to be public-only.
    expect(assignableExecutors({ kind: 'search', payload: {} }, ['api', 'codex'])).toEqual(['codex']);
    expect(assignableExecutors({ kind: 'search', payload: null }, ['api', 'codex'])).toEqual(['codex']);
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

  it('agrees with the direct API worker about which source lists it runs', () => {
    // scripts/compass_worker/api.py: a list whose set is exactly {"public"}.
    for (const sources of [['public'], ['public', 'public']]) {
      expect(isPublicOnlySources(sources), JSON.stringify(sources)).toBe(true);
      expect(directApiCanRunSearch({ sources }), JSON.stringify(sources)).toBe(true);
    }
    for (const sources of [[], ['watchlist'], ['linkedin'], ['public', 'linkedin'], ['public', 'watchlist'], ['public', 5], ['Public'], 'public', null, undefined, { 0: 'public' }]) {
      expect(isPublicOnlySources(sources), JSON.stringify(sources)).toBe(false);
      expect(directApiCanRunSearch({ sources }), JSON.stringify(sources)).toBe(false);
    }
    // Either list disqualifies: what the worker receives now, and what the next claim restores.
    expect(directApiCanRunSearch({ sources: ['public'], requestedSources: ['public', 'linkedin'] })).toBe(false);
    expect(directApiCanRunSearch({ sources: ['watchlist'], requestedSources: ['public'] })).toBe(false);
    expect(directApiCanRunSearch({ sources: ['public', 5], requestedSources: ['public'] })).toBe(false);
    expect(directApiCanRunSearch({ sources: ['public'], requestedSources: [] })).toBe(false);
    // A requestedSources that is not a list is ignored, as the claim ignores it.
    expect(directApiCanRunSearch({ sources: ['public'], requestedSources: 'linkedin' })).toBe(true);
    expect(directApiCanRunSearch(null)).toBe(false);
  });
});
