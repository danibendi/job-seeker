import Link from "next/link";
import type { PostingMoveReason } from "@/db/schema";
import { movedToClosedReason } from "@/lib/posting-status";

/** Home's line about roles a posting check moved to Closed, under the counts it helps explain: "To review" drops when a role still to review is among them. One link over its whole height. */
export function MovedToClosed({ counts }: { counts: Record<PostingMoveReason, number> }) {
  const count = counts.posting_closed + counts.not_seen_open;
  if (!count) return null;
  return <p className="faint tiny" style={{ marginTop: 6 }}><Link href="/pipeline?stage=closed" style={{ display: "block", padding: "4px 0" }}>{count} {count === 1 ? "role" : "roles"} moved to Closed in the past 7 days · <span className="link">show</span>{" "}<span style={{ display: "block" }}>{movedToClosedReason(counts)}</span></Link></p>;
}
