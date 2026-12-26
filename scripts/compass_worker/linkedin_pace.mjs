// Human-shaped timing and pointer movement for the LinkedIn reader.
//
// Everything here is a pure function of a random source, so tests pass a seeded
// one and get the same plan every time. Nothing here hides the browser from
// LinkedIn or makes it undetectable: it only keeps the reader from clicking and
// scrolling faster and more regularly than one person reading job listings.

/** A seeded random source (mulberry32). Same seed, same sequence. */
export function createRng(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** A seed from the operating system, for a real session. */
export function randomSeed() {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}

const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));

export function between(rng, minimum, maximum) {
  return minimum + (maximum - minimum) * rng();
}

export function whole(rng, minimum, maximum) {
  return Math.floor(between(rng, minimum, maximum + 1));
}

/**
 * A skewed delay: most values sit near `median`, a few are much longer, none
 * leave [minimum, maximum]. People's pauses look like this, not like a uniform
 * spread around a fixed number.
 */
export function skewed(rng, median, spread, minimum, maximum) {
  const u = Math.max(rng(), 1e-9);
  const normal = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
  return clamp(median * Math.exp(spread * normal), minimum, maximum);
}

/** Wait after a page starts loading, before the reader looks at it. */
export function settleDelay(rng) {
  return Math.round(skewed(rng, 1500, 0.35, 800, 4200));
}

/** A short hesitation before or after one action (a click, a glance). */
export function thinkDelay(rng) {
  return Math.round(skewed(rng, 620, 0.5, 220, 2600));
}

/** How long the mouse button stays down in a click. */
export function clickHold(rng) {
  return Math.round(skewed(rng, 88, 0.3, 45, 190));
}

/** A point inside a rectangle, away from its edges and never its exact centre. */
export function targetPoint(rng, rect) {
  const insetX = Math.min(rect.width * 0.28, 60);
  const insetY = Math.min(rect.height * 0.28, 14);
  return {
    x: Math.round(between(rng, rect.x + insetX, rect.x + rect.width - insetX)),
    y: Math.round(between(rng, rect.y + insetY, rect.y + rect.height - insetY)),
  };
}

/**
 * The pointer's way from one point to another: a slightly curved line walked in
 * uneven steps, slower at both ends, sometimes overshooting and coming back.
 * Returns the points to move through, each with the wait before it.
 */
export function pointerPath(rng, from, to, viewport) {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (distance < 2) return [{ x: to.x, y: to.y, waitMs: Math.round(between(rng, 12, 40)) }];
  const steps = clamp(Math.round(distance / between(rng, 22, 46)) + whole(rng, 3, 6), 5, 42);
  const bend = distance * between(rng, -0.16, 0.16);
  const control = {
    x: (from.x + to.x) / 2 - ((to.y - from.y) / distance) * bend,
    y: (from.y + to.y) / 2 + ((to.x - from.x) / distance) * bend,
  };
  const overshoot = distance > 160 && rng() < 0.22;
  const aim = overshoot
    ? { x: to.x + ((to.x - from.x) / distance) * between(rng, 6, 18), y: to.y + ((to.y - from.y) / distance) * between(rng, 6, 18) }
    : to;
  const points = [];
  for (let index = 1; index <= steps; index++) {
    const linear = index / steps;
    const eased = linear * linear * (3 - 2 * linear);
    const inverse = 1 - eased;
    const last = index === steps;
    points.push({
      x: inverse * inverse * from.x + 2 * inverse * eased * control.x + eased * eased * aim.x + (last ? 0 : between(rng, -1.2, 1.2)),
      y: inverse * inverse * from.y + 2 * inverse * eased * control.y + eased * eased * aim.y + (last ? 0 : between(rng, -1.2, 1.2)),
      // Slow start and finish, quicker in the middle.
      waitMs: between(rng, 7, 15) + 26 * Math.abs(linear - 0.5) * rng(),
    });
  }
  if (overshoot) {
    points.push({ x: (aim.x + to.x) / 2, y: (aim.y + to.y) / 2, waitMs: between(rng, 60, 150) });
    points.push({ x: to.x, y: to.y, waitMs: between(rng, 18, 44) });
  }
  const width = viewport?.width ?? Number.POSITIVE_INFINITY;
  const height = viewport?.height ?? Number.POSITIVE_INFINITY;
  return points.map((point) => ({
    x: Math.round(clamp(point.x, 1, width - 2)),
    y: Math.round(clamp(point.y, 1, height - 2)),
    waitMs: Math.round(point.waitMs),
  }));
}

/**
 * One burst of the mouse wheel: a few notches close together, then a pause.
 * `forward` false means the reader may also scroll back up a little, the way a
 * person re-reads a line. `notches` is negative for a burst that goes back up.
 */
export function wheelBurst(rng, { mayReverse = true } = {}) {
  const reverse = mayReverse && rng() < 0.11;
  const count = reverse ? whole(rng, 1, 2) : (rng() < 0.18 ? whole(rng, 4, 6) : whole(rng, 1, 3));
  const gaps = [];
  for (let index = 1; index < count; index++) gaps.push(Math.round(skewed(rng, 70, 0.4, 28, 210)));
  // Most pauses are a glance at the next lines; now and then the reader stops to read.
  const pauseMs = rng() < 0.14
    ? Math.round(skewed(rng, 2600, 0.4, 1300, 6500))
    : Math.round(skewed(rng, 720, 0.5, 240, 2400));
  return { notches: reverse ? -count : count, gaps, pauseMs };
}

/** The short wait between two looks at a list that has reached its end. */
export function endOfListDelay(rng) {
  return Math.round(skewed(rng, 380, 0.35, 180, 1100));
}

const wordCount = (words) => (Number.isFinite(words) && words > 0 ? Math.min(words, 6000) : 0);

/**
 * How long a job description stays on screen. It grows with the amount of text
 * and has three shapes: a glance that rules the role out, a skim, or a proper
 * read. A longer text is never read in less time than a shorter one of the same
 * shape and luck, and nothing exceeds `maximumMs`.
 */
export function readingPlan(rng, { words, maximumMs = 150_000 } = {}) {
  const count = wordCount(words);
  const roll = rng();
  const luck = between(rng, 0.72, 1.38);
  let mode, totalMs;
  if (roll < 0.3) {
    mode = "glance";
    totalMs = (3_800 + count * 6) * luck;
  } else if (roll < 0.86) {
    mode = "skim";
    // About 650 words a minute while scanning for what matters.
    totalMs = (6_500 + (count / 650) * 60_000) * luck;
  } else {
    mode = "read";
    // About 270 words a minute.
    totalMs = (9_000 + (count / 270) * 60_000) * luck;
  }
  return { mode, totalMs: Math.round(clamp(totalMs, 3_200, maximumMs)) };
}

/** Summary numbers for a list of waits, for the run record. No page content. */
export function summarize(values) {
  const sorted = values.filter((value) => Number.isFinite(value) && value >= 0).sort((left, right) => left - right);
  if (!sorted.length) return { count: 0, totalMs: 0, minMs: 0, medianMs: 0, p90Ms: 0, maxMs: 0 };
  const at = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
  return {
    count: sorted.length,
    totalMs: Math.round(sorted.reduce((sum, value) => sum + value, 0)),
    minMs: Math.round(sorted[0]),
    medianMs: Math.round(at(0.5)),
    p90Ms: Math.round(at(0.9)),
    maxMs: Math.round(sorted[sorted.length - 1]),
  };
}

/** Upper edges, in milliseconds, of the groups waits are counted in. */
export const WAIT_GROUPS = [100, 300, 1_000, 3_000, 10_000, 30_000];

/**
 * How many waits fell in each group (under 0.1 s, 0.3 s, 1 s, 3 s, 10 s, 30 s,
 * and longer). Unlike a median, counts from several commands can be added up.
 */
export function waitGroups(values) {
  const counts = Array(WAIT_GROUPS.length + 1).fill(0);
  for (const value of values) {
    if (!Number.isFinite(value) || value < 0) continue;
    const group = WAIT_GROUPS.findIndex((edge) => value < edge);
    counts[group === -1 ? WAIT_GROUPS.length : group] += 1;
  }
  return counts;
}
