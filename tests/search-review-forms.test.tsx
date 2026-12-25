import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/lib/actions', () => ({ answerSearchReview: vi.fn(), applySearchReview: vi.fn(), dismissSearchReview: vi.fn(), startSearchReview: vi.fn() }));
import { ProposalForm } from '@/components/search-review/proposal-form';
import { QuestionsForm } from '@/components/search-review/questions-form';
import { ReviewButtonForm } from '@/components/search-review/review-form';
import { StartReviewForm } from '@/components/search-review/start-review-form';
(globalThis as typeof globalThis & { React: typeof React }).React = React;

/**
 * The page as the server sends it, before its script runs. A form submitted
 * then goes to the browser, not to the submit handler: with the default GET
 * its fields (a note, the answers) would land in the address and so in access
 * logs and browser history.
 */
describe('search review forms before the page script runs', () => {
  const reviewId = '66666666-6666-4666-8666-666666666666';
  const questions = [1, 2, 3].map((n) => ({ id: `q${n}`, text: `Synthetic review question ${n}?`, choice: 'one' as const, options: ['First option', 'Second option'] }));
  const changes = [{ id: 'c1', field: 'minimumFitScore' as const, current: 60, proposed: 70, reason: 'Synthetic reason.' }];
  const forms = {
    'start with a note': <StartReviewForm />,
    'start again': <StartReviewForm withNote={false} label="Start a new review" />,
    'questions': <QuestionsForm reviewId={reviewId} questions={questions} assistantLabel="Assistant" />,
    'proposal': <ProposalForm reviewId={reviewId} changes={changes} />,
    'single button': <ReviewButtonForm action={vi.fn()} reviewId={reviewId}>Undo</ReviewButtonForm>,
  };

  it.each(Object.entries(forms))('%s: posts and cannot be submitted yet', (_name, form) => {
    const html = renderToStaticMarkup(form);
    const formTag = html.match(/<form[^>]*>/)?.[0] ?? '';
    expect(formTag).toContain('method="post"');
    const submits = [...html.matchAll(/<button[^>]*type="submit"[^>]*>/g)].map((match) => match[0]);
    expect(submits.length).toBeGreaterThan(0);
    // A disabled default button also blocks submitting with the Enter key.
    for (const button of submits) expect(button).toMatch(/\sdisabled=""/);
  });
});
