import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { QaList } from '@/components/qa-list';
import { answerHref, revealAnswer, revealAnswerNextFrame } from '@/lib/answer-link';
(globalThis as typeof globalThis & { React: typeof React }).React = React;

// A tap on an answer's notification opens the role's page at that answer, opened (DEV-121).

function page(href: string, entries: Record<string, { top: number; details?: { open: boolean }; hidden?: boolean }>) {
  const replaced: string[] = [];
  const scrolled: number[] = [];
  const win = {
    location: { href },
    history: { replaceState: (_data: unknown, _unused: string, url: string) => { replaced.push(url); } },
    scrollY: 1000,
    scrollTo: (_x: number, y: number) => { scrolled.push(y); },
  };
  const doc = {
    getElementById: (id: string) => {
      const entry = entries[id];
      return entry ? { getBoundingClientRect: () => ({ top: entry.top }), querySelector: () => entry.details ?? null, set hidden(value: boolean) { entry.hidden = value; } } : null;
    },
    querySelector: (selector: string) => (selector === '.appbar' ? { getBoundingClientRect: () => ({ height: 60 }) } : null),
  };
  return { win: win as unknown as Window, doc: doc as unknown as Document, replaced, scrolled };
}

describe('the address of an answer', () => {
  it('names the role and the question, and stays a path on this app', () => {
    expect(answerHref('job 1', 'req/1')).toBe('/jobs/job%201?answer=req%2F1');
  });

  it('opens the named answer and scrolls it to just below the sticky app bar, then forgets the parameter', () => {
    const details = { open: false };
    const { win, doc, replaced, scrolled } = page('https://app.example/jobs/j1?answer=r1&from=x#notes', { 'answer-r1': { top: 2400, details } });
    expect(revealAnswer(win, doc)).toBe(true);
    expect(details.open).toBe(true);
    expect(scrolled).toEqual([1000 + 2400 - 60 - 12]);
    expect(replaced).toEqual(['/jobs/j1?from=x#notes']);
  });

  it('leaves the page as it is when the address names no answer', () => {
    const details = { open: false };
    const { win, doc, replaced, scrolled } = page('https://app.example/jobs/j1', { 'answer-r1': { top: 2400, details } });
    expect(revealAnswer(win, doc)).toBe(false);
    expect(details.open).toBe(false);
    expect(scrolled).toEqual([]);
    expect(replaced).toEqual([]);
  });

  it('opens the page as usual when the question is no longer on it', () => {
    const { win, doc, replaced, scrolled } = page('https://app.example/jobs/j1?answer=gone', {});
    expect(revealAnswer(win, doc)).toBe(false);
    expect(scrolled).toEqual([]);
    expect(replaced).toEqual(['/jobs/j1']);
  });

  it('waits one frame before touching the address, so Next.js has taken over replaceState on a fresh load', () => {
    const details = { open: false };
    const { win, doc, replaced, scrolled } = page('https://app.example/jobs/j1?answer=r1', { 'answer-r1': { top: 2400, details } });
    const frames: Array<() => void> = [];
    const cancelled: number[] = [];
    const framed = Object.assign(win, {
      requestAnimationFrame: (run: () => void) => frames.push(run),
      cancelAnimationFrame: (frame: number) => { cancelled.push(frame); },
    });
    const callOff = revealAnswerNextFrame(framed, doc);
    expect(frames).toHaveLength(1);
    expect(replaced).toEqual([]);
    expect(scrolled).toEqual([]);
    expect(details.open).toBe(false);
    frames[0]();
    expect(replaced).toEqual(['/jobs/j1']);
    expect(scrolled).toEqual([1000 + 2400 - 60 - 12]);
    expect(details.open).toBe(true);
    callOff();
    expect(cancelled).toEqual([1]);
  });

  it('keeps a question older than the list shows on the page, hidden, and shows it when the address names it', () => {
    const created = new Date('2026-01-02T10:00:00Z');
    const requests = ['r1', 'r2', 'r3'].map((id) => ({ id, text: `Question ${id}`, status: 'answered' as const, responseMd: 'Yes.', errorMd: null, createdAt: created, answeredAt: created }));
    const html = renderToStaticMarkup(<QaList requests={requests} limit={2} />);
    expect(html).toContain('<div class="qa-item" id="answer-r2">');
    expect(html).toContain('<div class="qa-item" id="answer-r3" hidden="">');
    const entry = { top: 2400, details: { open: false }, hidden: true };
    const { win, doc } = page('https://app.example/jobs/j1?answer=r3', { 'answer-r3': entry });
    expect(revealAnswer(win, doc)).toBe(true);
    expect(entry.hidden).toBe(false);
    expect(entry.details.open).toBe(true);
  });

  it('gives every question on a role page the id its address points to, with answers closed', () => {
    const created = new Date('2026-01-02T10:00:00Z');
    const html = renderToStaticMarkup(<QaList requests={[
      { id: 'r1', text: 'Is it remote?', status: 'answered', responseMd: 'Yes.', errorMd: null, createdAt: created, answeredAt: created },
      { id: 'r2', text: 'Who leads the team?', status: 'open', responseMd: null, errorMd: null, createdAt: created, answeredAt: null },
    ]} />);
    expect(html).toContain('<div class="qa-item" id="answer-r1"><details class="disclosure quiet">');
    expect(html).toContain('<div class="qa-item" id="answer-r2">');
  });
});
