import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/actions', () => ({ controlAgentTask: vi.fn(), resumeWorker: vi.fn() }));
// Render the form's fields so the executor choices are visible.
vi.mock('@/components/save-form', () => ({ SaveForm: ({ children }: { children?: React.ReactNode }) => React.createElement('form', null, children) }));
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

  it('offers only Codex for a search review and every executor for other tasks', () => {
    const review = renderToStaticMarkup(<AgentTaskList tasks={[queued('search_review', '33333333-3333-4333-8333-333333333333')]} timeZone="UTC" />);
    expect(options(review)).toEqual(['codex']);
    const question = renderToStaticMarkup(<AgentTaskList tasks={[queued('question', '44444444-4444-4444-8444-444444444444')]} timeZone="UTC" />);
    expect(options(question)).toEqual(['api', 'hermes', 'codex']);
  });
});
