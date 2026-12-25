import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JUST_ADDED_CLASS, JUST_ADDED_MS, openedRowScrollDelta, revealWhenRendered, watchlistRowId, watchlistTabAfterAdd } from '@/components/reveal-row';

// After "Add source" the new Watchlist row was often below the visible part of a phone
// screen, so nothing showed that the save worked (DEV-132).

function fakeRow() {
  const classes = new Set<string>();
  const summary = { focus: vi.fn() };
  return {
    scrollIntoView: vi.fn(),
    classList: { add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name) },
    querySelector: vi.fn((selector: string) => (selector === 'summary' ? summary : null)),
    classes,
    summary,
  };
}

function fakeEnv({ reducedMotion = false } = {}) {
  const elements = new Map<string, ReturnType<typeof fakeRow>>();
  const observers: { callback: () => void; disconnected: boolean }[] = [];
  class FakeObserver {
    entry: { callback: () => void; disconnected: boolean };
    constructor(callback: () => void) { this.entry = { callback, disconnected: false }; observers.push(this.entry); }
    observe() {}
    disconnect() { this.entry.disconnected = true; }
  }
  const env = {
    document: { body: {} as HTMLElement, getElementById: (id: string) => elements.get(id) ?? null },
    window: {
      setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms) as unknown as number,
      clearTimeout: (id?: number) => clearTimeout(id),
      matchMedia: (query: string) => ({ matches: reducedMotion && query === '(prefers-reduced-motion: reduce)' }),
      MutationObserver: FakeObserver,
    },
  };
  // The list re-renders: the row appears and the observer hears about it.
  const render = (id: string) => {
    const row = fakeRow();
    elements.set(id, row);
    observers.filter((entry) => !entry.disconnected).forEach((entry) => entry.callback());
    return row;
  };
  return { env: env as unknown as Parameters<typeof revealWhenRendered>[1], render, elements, observers };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('showing a Watchlist site just added', () => {
  it('names the row by the saved site id, not by its name or place in the list', () => {
    expect(watchlistRowId('5b0c8f6e-0000-4000-8000-000000000001')).toBe('watchlist-source-5b0c8f6e-0000-4000-8000-000000000001');
  });

  it('switches tab only when the new site belongs to another tab', () => {
    expect(watchlistTabAfterAdd('company', 'company')).toBeNull();
    expect(watchlistTabAfterAdd('company', 'board')).toBe('/watchlist?kind=board');
    expect(watchlistTabAfterAdd('board', 'alert')).toBe('/watchlist?kind=alert');
  });

  it('waits for the refreshed list, then centres the new row, focuses its heading without scrolling, and tints it briefly', () => {
    const { env, render, observers } = fakeEnv();
    const id = watchlistRowId('new-site');
    revealWhenRendered(id, env);
    render(watchlistRowId('other-site'));
    const row = render(id);
    expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
    expect(row.summary.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(row.classes.has(JUST_ADDED_CLASS)).toBe(true);
    expect(observers.every((entry) => entry.disconnected)).toBe(true);
    // A later re-render (a refresh) does not reveal it again.
    observers[0].callback();
    expect(row.scrollIntoView).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(JUST_ADDED_MS);
    expect(row.classes.has(JUST_ADDED_CLASS)).toBe(false);
  });

  it('jumps without smooth scrolling when the person asks for reduced motion', () => {
    const { env, render } = fakeEnv({ reducedMotion: true });
    revealWhenRendered(watchlistRowId('new-site'), env);
    const row = render(watchlistRowId('new-site'));
    expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
  });

  it('gives up quietly when the row never appears', () => {
    const { env, render, observers } = fakeEnv();
    revealWhenRendered(watchlistRowId('new-site'), env);
    vi.advanceTimersByTime(10_000);
    expect(observers[0].disconnected).toBe(true);
    const late = render(watchlistRowId('new-site'));
    expect(late.scrollIntoView).not.toHaveBeenCalled();
  });

  it('keeps the tint static, without the fade, under reduced motion', () => {
    const css = readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.disclosure\.just-added \{ animation: just-added 2800ms ease-out; \}/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.disclosure\.just-added \{ animation: none;/);
    expect(JUST_ADDED_MS).toBe(2800);
  });
});

// Opening a row near the bottom of a phone screen showed only its first line above the tab bar.
describe('a Watchlist row opened near the bottom of the screen', () => {
  const view = { top: 66, bottom: 750 };

  it('stays put while its end is in view', () => {
    expect(openedRowScrollDelta({ top: 300, bottom: 700 }, view)).toBe(0);
  });

  it('scrolls just far enough to show its end', () => {
    expect(openedRowScrollDelta({ top: 690, bottom: 1000 }, view)).toBe(262);
  });

  it('brings a row taller than the space to just under the app bar', () => {
    expect(openedRowScrollDelta({ top: 690, bottom: 1500 }, view)).toBe(612);
  });
});
