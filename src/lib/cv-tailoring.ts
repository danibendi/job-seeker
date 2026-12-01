// CV tailoring: a proposal is a list of wording changes against a copy of one CV.
// The copy is taken when the proposal is saved. The role's CV is that copy with
// the accepted changes applied; the CV variant itself is never edited.

export const CV_TAILORING_PURPOSE = "cv_tailoring";
export const MAX_TAILORING_CHANGES = 20;

export type TailoringDecision = "pending" | "accepted" | "rejected";
export type TailoringChangeInput = { id: string; section: string; current: string; proposed: string; rationale: string };
type DecidedChange = Pick<TailoringChangeInput, "id" | "current" | "proposed"> & { decision: TailoringDecision };

/** Where each change sits in a rendered CV text. */
export type TailoringSpan = { id: string; start: number; end: number; decision: TailoringDecision };

function occurrences(haystack: string, needle: string) {
  const found: number[] = [];
  if (!needle) return found;
  let from = 0;
  while (true) {
    const index = haystack.indexOf(needle, from);
    if (index < 0) return found;
    found.push(index);
    from = index + 1;
  }
}

/**
 * Returns the first reason the changes cannot be applied to this CV text, or null.
 * Every change must quote wording found exactly once in the CV, and no two changes
 * may touch the same text, so each one can be applied on its own.
 */
export function tailoringChangesIssue(contentMd: string, changes: readonly TailoringChangeInput[]): string | null {
  if (changes.length > MAX_TAILORING_CHANGES) return `Propose at most ${MAX_TAILORING_CHANGES} changes`;
  const ids = new Set<string>();
  const spans: Array<{ id: string; start: number; end: number }> = [];
  for (const change of changes) {
    if (ids.has(change.id)) return `Change id ${change.id} is used twice`;
    ids.add(change.id);
    if (!change.current.trim()) return `Change ${change.id} must quote the CV's current wording`;
    if (!change.proposed.trim()) return `Change ${change.id} must propose new wording`;
    if (change.proposed === change.current) return `Change ${change.id} proposes the wording the CV already has`;
    const found = occurrences(contentMd, change.current);
    if (found.length === 0) return `Change ${change.id} quotes wording that is not in the CV; copy the current wording exactly`;
    if (found.length > 1) return `Change ${change.id} quotes wording that appears ${found.length} times in the CV; quote a longer passage that appears once`;
    spans.push({ id: change.id, start: found[0], end: found[0] + change.current.length });
  }
  spans.sort((left, right) => left.start - right.start);
  for (let index = 1; index < spans.length; index += 1) {
    if (spans[index].start < spans[index - 1].end) return `Changes ${spans[index - 1].id} and ${spans[index].id} overlap; combine them into one change`;
  }
  return null;
}

/**
 * The role's CV text: the saved copy with accepted wording in place. Pending and
 * rejected changes keep the copy's wording. Spans locate every change in the result.
 */
export function applyTailoring(baseContentMd: string, changes: readonly DecidedChange[]) {
  const located = changes
    .map((change) => ({ change, start: baseContentMd.indexOf(change.current) }))
    .filter((item) => item.start >= 0 && item.change.current.length > 0)
    .sort((left, right) => left.start - right.start);
  let contentMd = "";
  let cursor = 0;
  const spans: TailoringSpan[] = [];
  for (const { change, start } of located) {
    // A saved proposal never overlaps; skip defensively rather than corrupt the text.
    if (start < cursor) continue;
    contentMd += baseContentMd.slice(cursor, start);
    const text = change.decision === "accepted" ? change.proposed : change.current;
    spans.push({ id: change.id, start: contentMd.length, end: contentMd.length + text.length, decision: change.decision });
    contentMd += text;
    cursor = start + change.current.length;
  }
  contentMd += baseContentMd.slice(cursor);
  return { contentMd, spans };
}

/** Finds each block's raw text in order, so highlights can follow change ids rather than wording. */
export function blockRanges(contentMd: string, raws: readonly string[]) {
  let cursor = 0;
  return raws.map((raw) => {
    const start = contentMd.indexOf(raw, cursor);
    if (start < 0) return null;
    cursor = start + raw.length;
    return { start, end: start + raw.length };
  });
}

export function hasRoleCopy(tailoring: { baseContentMd: string | null; status: string; changes: readonly { decision: TailoringDecision }[] }) {
  if (tailoring.baseContentMd === null || tailoring.status === "dismissed") return false;
  // Every change rejected: nothing differs from the original, so no role CV is kept.
  return tailoring.status === "proposed" || tailoring.changes.some((change) => change.decision === "accepted");
}

type RoleRequest = { id: string; status: string; purpose: string; createdAt: Date; updatedAt: Date; payload: Record<string, unknown>; responseMd: string | null };
type RoleTailoring = { id: string; status: string; baseContentMd: string | null; createdAt: Date; changes: readonly { decision: TailoringDecision }[] };

export type RoleTailoringState =
  | { kind: "working"; requestId: string }
  | { kind: "review"; tailoringId: string }
  | { kind: "ready"; tailoringId: string }
  | { kind: "failed"; requestId: string }
  | { kind: "idle"; reason: string | null };

/** What the role offers for its CV, keyed on the tailoring request rather than the request's wording. */
export function roleTailoringState(requests: readonly RoleRequest[], tailorings: readonly RoleTailoring[]): RoleTailoringState {
  // Latest activity first: a retried older request that just finished outranks a newer one dismissed earlier.
  const tailoringRequests = requests.filter((request) => request.purpose === CV_TAILORING_PURPOSE && request.status !== "dismissed")
    .sort((left, right) => +right.updatedAt - +left.updatedAt);
  const active = tailoringRequests.find((request) => request.status === "open" || request.status === "in_progress");
  if (active) return { kind: "working", requestId: active.id };
  const proposed = [...tailorings].sort((left, right) => +right.createdAt - +left.createdAt)
    .find((tailoring) => tailoring.status === "proposed");
  if (proposed) return { kind: "review", tailoringId: proposed.id };
  const kept = [...tailorings].sort((left, right) => +right.createdAt - +left.createdAt).find(hasRoleCopy);
  if (kept) return { kind: "ready", tailoringId: kept.id };
  const latest = tailoringRequests[0];
  // The proposal and its request are read separately; a save between the two reads
  // shows the request's outcome first. Trust it rather than offer Tailor my CV.
  const published = latest?.status === "answered" && latest.payload.outcome === "proposed" && typeof latest.payload.tailoringId === "string" ? latest.payload.tailoringId : null;
  if (published && !tailorings.some((tailoring) => tailoring.id === published)) return { kind: "review", tailoringId: published };
  if (latest?.status === "failed") return { kind: "failed", requestId: latest.id };
  if (latest?.status === "answered" && latest.payload.outcome === "no_changes") {
    const reason = typeof latest.payload.reason === "string" && latest.payload.reason.trim() ? latest.payload.reason.trim() : latest.responseMd;
    return { kind: "idle", reason: reason ?? null };
  }
  return { kind: "idle", reason: null };
}
