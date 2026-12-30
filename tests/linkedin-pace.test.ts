import { describe, expect, it } from "vitest";
import {
  clickHold, createRng, endOfListDelay, pointerPath, readingPlan, settleDelay, summarize, targetPoint, thinkDelay, wheelBurst,
} from "../scripts/compass_worker/linkedin_pace.mjs";

const sample = <T>(count: number, draw: () => T) => Array.from({ length: count }, draw);
const spread = (values: number[]) => {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length) / mean;
};

describe("LinkedIn reader pacing", () => {
  it("repeats exactly for the same seed and differs for another", () => {
    const first = createRng(41), second = createRng(41), other = createRng(42);
    const a = sample(20, () => settleDelay(first)), b = sample(20, () => settleDelay(second)), c = sample(20, () => settleDelay(other));
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it("keeps every wait inside its limits and never falls into a regular rhythm", () => {
    const rng = createRng(7);
    for (const [draw, minimum, maximum] of [
      [settleDelay, 800, 4200], [thinkDelay, 220, 2600], [clickHold, 45, 190], [endOfListDelay, 180, 1100],
    ] as const) {
      const waits = sample(600, () => draw(rng));
      expect(Math.min(...waits)).toBeGreaterThanOrEqual(minimum);
      expect(Math.max(...waits)).toBeLessThanOrEqual(maximum);
      // Many different values, widely spread: not a fixed number with a little noise.
      expect(new Set(waits).size).toBeGreaterThan(60);
      expect(spread(waits)).toBeGreaterThan(0.2);
      // Most waits are short and a few are much longer.
      const sorted = [...waits].sort((left, right) => left - right);
      expect(sorted[Math.floor(sorted.length * 0.95)]).toBeGreaterThan(sorted[Math.floor(sorted.length / 2)] * 1.5);
    }
  });

  it("keeps a job on screen longer the more there is to read", () => {
    for (let seed = 1; seed <= 300; seed++) {
      // The same seed means the same mood and luck; only the amount of text differs.
      const short = readingPlan(createRng(seed), { words: 120 });
      const long = readingPlan(createRng(seed), { words: 900 });
      expect(long.mode).toBe(short.mode);
      expect(long.totalMs).toBeGreaterThan(short.totalMs);
      expect(short.totalMs).toBeGreaterThanOrEqual(3_200);
      expect(long.totalMs).toBeLessThanOrEqual(150_000);
    }
    const rng = createRng(11);
    const plans = sample(3_000, () => readingPlan(rng, { words: 450 }));
    const share = (mode: string) => plans.filter((plan) => plan.mode === mode).length / plans.length;
    expect(share("glance")).toBeGreaterThan(0.25);
    expect(share("glance")).toBeLessThan(0.35);
    expect(share("skim")).toBeGreaterThan(0.5);
    expect(share("read")).toBeGreaterThan(0.1);
    expect(share("read")).toBeLessThan(0.19);
    // A proper read of a 450-word text takes a minute or more; a glance takes seconds.
    const times = (mode: string) => plans.filter((plan) => plan.mode === mode).map((plan) => plan.totalMs);
    expect(Math.min(...times("read"))).toBeGreaterThan(60_000);
    expect(Math.max(...times("glance"))).toBeLessThan(10_000);
  });

  it("never plans a read longer than the time it is given", () => {
    const rng = createRng(5);
    for (const plan of sample(500, () => readingPlan(rng, { words: 5_000, maximumMs: 40_000 }))) {
      expect(plan.totalMs).toBeLessThanOrEqual(40_000);
    }
    expect(readingPlan(createRng(3), { words: Number.NaN }).totalMs).toBeGreaterThanOrEqual(3_200);
  });

  it("turns the wheel in uneven bursts and sometimes back up", () => {
    const rng = createRng(19);
    const bursts = sample(2_000, () => wheelBurst(rng));
    for (const burst of bursts) {
      expect(Math.abs(burst.notches)).toBeGreaterThanOrEqual(1);
      expect(Math.abs(burst.notches)).toBeLessThanOrEqual(6);
      expect(burst.gaps).toHaveLength(Math.abs(burst.notches) - 1);
      expect(burst.pauseMs).toBeGreaterThanOrEqual(240);
      expect(burst.pauseMs).toBeLessThanOrEqual(6_500);
    }
    const back = bursts.filter((burst) => burst.notches < 0).length / bursts.length;
    expect(back).toBeGreaterThan(0.06);
    expect(back).toBeLessThan(0.17);
    expect(new Set(bursts.map((burst) => burst.notches)).size).toBeGreaterThanOrEqual(6);
    expect(spread(bursts.map((burst) => burst.pauseMs))).toBeGreaterThan(0.5);
    // Some pauses are long enough to read a few lines.
    expect(bursts.filter((burst) => burst.pauseMs > 1_300).length).toBeGreaterThan(200);
    const forward = createRng(19);
    expect(sample(500, () => wheelBurst(forward, { mayReverse: false })).every((burst) => burst.notches > 0)).toBe(true);
  });

  it("moves the pointer along a curved path in uneven steps and lands on the target", () => {
    const viewport = { width: 1366, height: 768 };
    let bent = 0, overshot = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const rng = createRng(seed);
      const from = { x: 80, y: 600 }, to = { x: 1100, y: 140 };
      const path = pointerPath(rng, from, to, viewport);
      expect(path.length).toBeGreaterThanOrEqual(5);
      expect(path.at(-1)).toMatchObject(to);
      for (const point of path) {
        expect(point.x).toBeGreaterThanOrEqual(1);
        expect(point.x).toBeLessThanOrEqual(viewport.width - 2);
        expect(point.y).toBeGreaterThanOrEqual(1);
        expect(point.y).toBeLessThanOrEqual(viewport.height - 2);
        expect(point.waitMs).toBeGreaterThanOrEqual(7);
      }
      // No jump: the first step covers only a small part of the way.
      expect(Math.hypot(path[0].x - from.x, path[0].y - from.y)).toBeLessThan(Math.hypot(to.x - from.x, to.y - from.y) / 4);
      expect(new Set(path.map((point) => point.waitMs)).size).toBeGreaterThan(3);
      // How far the path strays from the straight line between the two points.
      const length = Math.hypot(to.x - from.x, to.y - from.y);
      const stray = Math.max(...path.map((point) =>
        Math.abs((to.y - from.y) * point.x - (to.x - from.x) * point.y + to.x * from.y - to.y * from.x) / length));
      if (stray > 12) bent += 1;
      if (path.some((point) => point.x > to.x)) overshot += 1;
    }
    expect(bent).toBeGreaterThan(120);
    expect(overshot).toBeGreaterThan(15);
    expect(overshot).toBeLessThan(90);
    // A pointer that is already there does not wander.
    expect(pointerPath(createRng(1), { x: 10, y: 10 }, { x: 10, y: 10 }, viewport)).toHaveLength(1);
  });

  it("aims inside a control, away from its edges and not always at its centre", () => {
    const rng = createRng(23);
    const rect = { x: 200, y: 300, width: 180, height: 22 };
    const points = sample(400, () => targetPoint(rng, rect));
    for (const point of points) {
      expect(point.x).toBeGreaterThan(rect.x + 20);
      expect(point.x).toBeLessThan(rect.x + rect.width - 20);
      expect(point.y).toBeGreaterThan(rect.y + 3);
      expect(point.y).toBeLessThan(rect.y + rect.height - 3);
    }
    expect(new Set(points.map((point) => point.x)).size).toBeGreaterThan(40);
  });

  it("summarises waits as numbers only", () => {
    expect(summarize([])).toEqual({ count: 0, totalMs: 0, minMs: 0, medianMs: 0, p90Ms: 0, maxMs: 0 });
    expect(summarize([400, 100, 300, 200, Number.NaN, -5])).toEqual({ count: 4, totalMs: 1000, minMs: 100, medianMs: 300, p90Ms: 400, maxMs: 400 });
  });
});
