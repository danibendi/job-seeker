import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import postcss, { type AtRule, type Container, type Rule } from 'postcss';
import { describe, expect, it, vi } from 'vitest';
vi.mock('next/navigation', () => ({ useRouter: () => ({ back: vi.fn(), push: vi.fn() }) }));
import { AppBar } from '@/components/app-bar';
import { APPBAR_MEASURED_PROPERTY, watchAppBarHeight } from '@/components/app-bar-height';
(globalThis as typeof globalThis & { React: typeof React }).React = React;

// In-page links such as "Held task" and "Parent search" on Operator → Tasks jump to a task card.
// The sticky app bar must not cover the card's first line after the jump (DEV-179).
const css = postcss.parse(readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8'));

function declaration(container: Container, selector: string, property: string) {
  let value: string | undefined;
  container.each((node) => {
    if (node.type !== 'rule' || !(node as Rule).selectors.includes(selector)) return;
    (node as Rule).walkDecls(property, (decl) => { value = decl.value; });
  });
  return value;
}

const desktop = css.nodes.find((node): node is AtRule => node.type === 'atrule' && node.name === 'media' && node.params === '(min-width: 900px)');

describe('in-page link offset below the sticky app bar', () => {
  it('pads every fragment jump by the rendered app bar height, falling back to its standard height, plus a gap', () => {
    expect(declaration(css, 'html', 'scroll-padding-top')).toBe(`calc(var(${APPBAR_MEASURED_PROPERTY}, var(--appbar-h)) + 12px)`);
  });

  it('gives the app bar its standard height: 56 px on phones (plus the notch) and 64 px on desktop', () => {
    expect(declaration(css, '.appbar', 'min-height')).toBe('var(--appbar-h)');
    expect(declaration(css, ':root', '--appbar-h')).toBe('calc(56px + env(safe-area-inset-top))');
    expect(desktop).toBeDefined();
    expect(declaration(desktop!, ':root', '--appbar-h')).toBe('64px');
  });

  it('measures the app bar on every page that shows one', () => {
    const html = renderToStaticMarkup(<AppBar title="Agent activity" />);
    expect(html).toMatch(/^<header class="appbar">.*<span hidden="" data-appbar-height=""><\/span><\/header>$/);
  });

  it('follows the app bar when it grows, such as when large text wraps its actions, and clears the value when it leaves', () => {
    const values = new Map<string, string>();
    const root = { style: { setProperty: (name: string, value: string) => values.set(name, value), removeProperty: (name: string) => values.delete(name) } };
    let height = 56;
    const bar = { getBoundingClientRect: () => ({ height }) };
    let resized = () => {};
    let disconnected = false;
    const stop = watchAppBarHeight(bar, root, (callback) => { resized = callback; return { disconnect: () => { disconnected = true; } }; });
    expect(values.get(APPBAR_MEASURED_PROPERTY)).toBe('56px');
    height = 92.4;
    resized();
    expect(values.get(APPBAR_MEASURED_PROPERTY)).toBe('93px');
    stop();
    expect(disconnected).toBe(true);
    expect(values.has(APPBAR_MEASURED_PROPERTY)).toBe(false);
  });
});
