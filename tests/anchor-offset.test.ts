import { readFileSync } from 'node:fs';
import postcss, { type AtRule, type Container, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

// In-page links such as Activity's "Held task" and "Parent search" jump to a task card.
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
  it('pads every fragment jump by the app bar height plus a gap', () => {
    expect(declaration(css, 'html', 'scroll-padding-top')).toMatch(/^calc\(var\(--appbar-h\) \+ \d+px\)$/);
  });

  it('keeps the app bar and the offset on one height: 56 px on phones (plus the notch) and 64 px on desktop', () => {
    expect(declaration(css, '.appbar', 'min-height')).toBe('var(--appbar-h)');
    expect(declaration(css, ':root', '--appbar-h')).toBe('calc(56px + env(safe-area-inset-top))');
    expect(desktop).toBeDefined();
    expect(declaration(desktop!, ':root', '--appbar-h')).toBe('64px');
  });
});
