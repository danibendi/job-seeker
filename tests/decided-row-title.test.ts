import { readFileSync } from 'node:fs';
import postcss, { type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

// A decided row on Home keeps its role's title beside "Add a reason" and "Undo". On a phone that
// leaves the title about a third of the row, where two lines cut "Design Programme Coordinator".
const css = postcss.parse(readFileSync(new URL('../src/app/globals.css', import.meta.url), 'utf8'));

function rules(selector: string): Rule[] {
  const found: Rule[] = [];
  css.walkRules((rule) => { if (rule.selectors.includes(selector)) found.push(rule); });
  return found;
}

describe("a decided row's title on Home", () => {
  it('wraps onto as many lines as it needs instead of being cut', () => {
    const own = rules('.rv-role.truncate');
    expect(own).toHaveLength(1);
    const declared = Object.fromEntries(own[0].nodes.flatMap((node) => node.type === 'decl' ? [[node.prop, node.value]] : []));
    expect(declared).toMatchObject({ overflow: 'visible', 'white-space': 'normal', 'overflow-wrap': 'anywhere' });
    expect(declared).not.toHaveProperty('-webkit-line-clamp');
  });

  it('still limits the titles of roles waiting for a decision to two lines', () => {
    const waiting = rules('.rv-head .title.truncate');
    expect(waiting).toHaveLength(1);
    expect(waiting[0].nodes.some((node) => node.type === 'decl' && node.prop === '-webkit-line-clamp' && node.value === '2')).toBe(true);
  });
});
