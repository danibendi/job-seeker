import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isOffline, mayRefresh } from '@/lib/page-refresh';

// Home and the task pages refresh themselves on a timer and when shown again. Offline that refresh
// cannot fetch the page, and Next.js replaces the page with the browser's error page: a reasons
// note typed on Home was lost that way.
describe('a page that refreshes itself', () => {
  it('refreshes while it is shown and the device is online', () => {
    expect(mayRefresh({ visibilityState: 'visible' }, { onLine: true })).toBe(true);
  });

  it('does not refresh while the device is offline', () => {
    expect(mayRefresh({ visibilityState: 'visible' }, { onLine: false })).toBe(false);
  });

  it('does not refresh while it is hidden', () => {
    expect(mayRefresh({ visibilityState: 'hidden' }, { onLine: true })).toBe(false);
  });

  it('treats a device that cannot tell as online', () => {
    expect(mayRefresh({ visibilityState: 'visible' }, {})).toBe(true);
  });

  const source = (file: string) => readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8');

  it('is what both refreshers ask, and both start again when the device is back online', () => {
    for (const file of ['task-refresh.tsx', 'refresh-when-stale.tsx']) {
      expect(source(file), file).toContain('mayRefresh(document, navigator)');
      expect(source(file), file).toMatch(/addEventListener\("online", \w+\)/);
      expect(source(file), file).toMatch(/removeEventListener\("online", \w+\)/);
      // Every refresh in the file goes through the check.
      expect(source(file).match(/router\.refresh\(\)/g), file).toHaveLength(1);
    }
  });

  it('has the follow-up refreshes of a LinkedIn card button wait for the connection, hidden or not, and makes one up when it is back', () => {
    expect(isOffline({ onLine: false })).toBe(true);
    expect(isOffline({ onLine: true })).toBe(false);
    expect(isOffline({})).toBe(false);
    const file = 'settings/linkedin-card-actions.tsx';
    expect(source(file)).toContain('owed.current = isOffline(navigator);');
    expect(source(file)).not.toContain('mayRefresh');
    expect(source(file)).toMatch(/addEventListener\("online", \w+\)/);
    expect(source(file)).toMatch(/removeEventListener\("online", \w+\)/);
    expect(source(file).match(/router\.refresh\(\)/g)).toHaveLength(1);
  });
});
