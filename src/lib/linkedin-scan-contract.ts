import { z } from "zod";
import { stableJsonHash } from "./agent-task-contract";
import { LINKEDIN_TROUBLES } from "./linkedin-pacing";

export const LINKEDIN_BOOTSTRAP_LOOKBACK_SECONDS = 30 * 24 * 60 * 60;
export const LINKEDIN_DAILY_LOOKBACK_SECONDS = 24 * 60 * 60;
export const LINKEDIN_PROVIDER_PAGE_SIZE = 25;
export const LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE = 40;
export const LINKEDIN_PROVIDER_VISIBLE_RESULT_CAP = LINKEDIN_PROVIDER_PAGE_SIZE * LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE;
export const LINKEDIN_SCAN_MAX_LANES = 64;
export const LINKEDIN_SCAN_MAX_PENDING_DETAILS_RETURNED = 300;
export const linkedinScanTrackSchema = z.enum(["fresh", "backfill"]);

const linkedinJobIdSchema = z.string().regex(/^\d{6,40}$/, "LinkedIn job ID must be numeric");
const cursorSchema = z.string().min(1).max(2_000).refine((value) => !/[\r\n]/.test(value), "Cursor must be one line");

function validLinkedinSearchUrl(value: string) {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" || !["linkedin.com", "www.linkedin.com"].includes(parsed.hostname.toLowerCase())) return false;
    if (parsed.username || parsed.password || parsed.hash || !/^\/jobs\/search\/?$/.test(parsed.pathname)) return false;
    if (parsed.searchParams.has("f_TPR")) return false;
    const entries = [...parsed.searchParams.entries()];
    if (entries.length > 20 || new Set(entries.map(([key]) => key)).size !== entries.length) return false;
    return entries.every(([key, valuePart]) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) && valuePart.length <= 500);
  } catch {
    return false;
  }
}

export const linkedinScanLaneSchema = z.object({
  lane_key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/),
  query: z.string().trim().min(1).max(500),
  search_url: z.string().max(4_000).refine(validLinkedinSearchUrl, "A bounded LinkedIn jobs search URL without f_TPR is required"),
}).superRefine((lane, context) => {
  const keywords = new URL(lane.search_url).searchParams.get("keywords")?.trim();
  if (keywords && keywords !== lane.query) context.addIssue({ code: "custom", path: ["search_url"], message: "LinkedIn keywords must match the lane query" });
});

export const linkedinScanPlanSchema = z.object({
  schema_version: z.literal(2),
  // Revision 2 excludes LinkedIn recommendation cards from search results.
  // Legacy plans retain their original hash; corrected discovery starts its own
  // bootstrap instead of inheriting pending recommendations or settled pages.
  collector_revision: z.union([z.literal(1), z.literal(2)]).optional(),
  track: linkedinScanTrackSchema.default("backfill"),
  policy_hash: z.string().length(64),
  lanes: z.array(linkedinScanLaneSchema).min(1).max(LINKEDIN_SCAN_MAX_LANES),
}).superRefine((plan, context) => {
  const keys = new Set<string>();
  for (const [index, lane] of plan.lanes.entries()) {
    if (keys.has(lane.lane_key)) context.addIssue({ code: "custom", path: ["lanes", index, "lane_key"], message: "Lane keys must be unique" });
    keys.add(lane.lane_key);
  }
});

export const linkedinScanPageSchema = z.object({
  track: linkedinScanTrackSchema.default("backfill"),
  plan_hash: z.string().length(64),
  lane_key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/),
  page: z.number().int().min(1).max(100_000),
  page_complete: z.literal(true),
  source_cursor: cursorSchema.optional(),
  next_cursor: cursorSchema.optional(),
  job_ids: z.array(linkedinJobIdSchema).max(300),
  pending_detail_job_ids: z.array(linkedinJobIdSchema).max(300).default([]),
  exhausted: z.boolean(),
}).superRefine((page, context) => {
  const ids = new Set(page.job_ids);
  if (ids.size !== page.job_ids.length) context.addIssue({ code: "custom", path: ["job_ids"], message: "Job IDs must be unique" });
  if (new Set(page.pending_detail_job_ids).size !== page.pending_detail_job_ids.length) context.addIssue({ code: "custom", path: ["pending_detail_job_ids"], message: "Pending detail job IDs must be unique" });
  if (page.pending_detail_job_ids.some((id) => !ids.has(id))) context.addIssue({ code: "custom", path: ["pending_detail_job_ids"], message: "Pending detail IDs must occur on this page" });
  if (page.exhausted && page.next_cursor !== undefined) context.addIssue({ code: "custom", path: ["next_cursor"], message: "An exhausted page cannot have a next cursor" });
  if (!page.exhausted && !page.next_cursor) context.addIssue({ code: "custom", path: ["next_cursor"], message: "A non-exhausted page requires a next cursor" });
  if (!page.exhausted && page.job_ids.length === 0) context.addIssue({ code: "custom", path: ["job_ids"], message: "An empty page must be exhausted" });
});

export const linkedinScanDetailsSchema = z.object({
  track: linkedinScanTrackSchema.default("backfill"),
  plan_hash: z.string().length(64),
  job_ids: z.array(linkedinJobIdSchema).min(1).max(300),
}).superRefine((input, context) => {
  if (new Set(input.job_ids).size !== input.job_ids.length) context.addIssue({ code: "custom", path: ["job_ids"], message: "Job IDs must be unique" });
});

// authentication_required means LinkedIn signed the account out (or showed another
// account); it marks the connection Signed out. A worker that cannot plan its scan
// (no target roles, no place) records configuration_required instead.
// source_backoff means LinkedIn refused a page, answered slowly or with errors:
// the worker stopped reading at once and nothing more is read that day.
export const LINKEDIN_SCAN_STOP_REASONS = ["source_cap", "authentication_required", "configuration_required", "browser_unavailable", "pagination_unverified", "detail_unavailable", "page_budget", "detail_budget", "time_budget", "source_backoff"] as const;
export const linkedinScanStopSchema = z.object({
  track: linkedinScanTrackSchema.default("backfill"),
  plan_hash: z.string().length(64),
  lane_key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/).optional(),
  detail_job_id: linkedinJobIdSchema.optional(),
  pending_detail_job_ids: z.array(linkedinJobIdSchema).max(300).default([]),
  reason: z.enum(LINKEDIN_SCAN_STOP_REASONS),
  // What kind of trouble ended the reading, said the moment it is seen:
  // challenge, different_account or signed_out with authentication_required;
  // refused, slow or errors with source_backoff.
  trouble: z.enum(LINKEDIN_TROUBLES).optional(),
}).superRefine((input, context) => {
  const kinds: readonly string[] = input.reason === "authentication_required" ? ["challenge", "different_account", "signed_out"]
    : input.reason === "source_backoff" ? ["refused", "slow", "errors"] : [];
  if (input.trouble && !kinds.includes(input.trouble)) context.addIssue({ code: "custom", path: ["trouble"], message: "This kind of trouble does not go with this stop reason" });
  if (new Set(input.pending_detail_job_ids).size !== input.pending_detail_job_ids.length) context.addIssue({ code: "custom", path: ["pending_detail_job_ids"], message: "Pending detail job IDs must be unique" });
  if (input.pending_detail_job_ids.length && !input.lane_key) context.addIssue({ code: "custom", path: ["lane_key"], message: "A lane is required when preserving incomplete-page pending IDs" });
  if (input.reason === "detail_unavailable" && !input.detail_job_id) context.addIssue({ code: "custom", path: ["detail_job_id"], message: "An unavailable detail stop requires its job ID" });
  if (input.reason !== "detail_unavailable" && input.detail_job_id) context.addIssue({ code: "custom", path: ["detail_job_id"], message: "A detail job ID is only valid for unavailable detail evidence" });
});

/**
 * How a sign-in session ended, as its worker reports it with
 * `finish_linkedin_signin`. A connected sign-in names the one account LinkedIn
 * showed and the connection it was made on: the two-letter country of the
 * home-type connection the provider confirmed, or `local` for a local browser.
 * Every report says what the worker confirmed about the profile's browsers:
 * `browser_closed` when its own is gone (or it started none), `swept` when it
 * completed its sweep of browsers earlier sessions may have left.
 */
export const linkedinSigninFinishSchema = z.object({
  outcome: z.enum(["connected", "expired", "failed"]),
  account_name: z.string().min(1).max(200).optional(),
  connection: z.string().regex(/^([A-Za-z]{2}|local)$/).optional(),
  // What the worker confirmed about the browsers on the profile. Without a
  // confirmation the app keeps its hold on the profile until it runs out.
  browser_closed: z.boolean().optional(),
  swept: z.boolean().optional(),
});

export type LinkedinScanPlan = z.infer<typeof linkedinScanPlanSchema>;
export type LinkedinScanPage = z.infer<typeof linkedinScanPageSchema>;
export type LinkedinScanDetails = z.infer<typeof linkedinScanDetailsSchema>;
export type LinkedinScanStop = z.infer<typeof linkedinScanStopSchema>;
export type LinkedinScanTrack = z.infer<typeof linkedinScanTrackSchema>;

export function normalizedLinkedinScanPlan(plan: LinkedinScanPlan) {
  return {
    schemaVersion: 2 as const,
    ...(plan.collector_revision === 2 ? { collectorRevision: 2 as const } : {}),
    cadence: {
      bootstrapLookbackSeconds: LINKEDIN_BOOTSTRAP_LOOKBACK_SECONDS,
      dailyLookbackSeconds: LINKEDIN_DAILY_LOOKBACK_SECONDS,
      providerPageSize: LINKEDIN_PROVIDER_PAGE_SIZE,
      providerMaxPagesPerLane: LINKEDIN_PROVIDER_MAX_PAGES_PER_LANE,
    },
    lanes: [...plan.lanes]
      .map((lane) => ({ laneKey: lane.lane_key, query: lane.query, searchUrl: lane.search_url }))
      .sort((left, right) => left.laneKey.localeCompare(right.laneKey)),
  };
}

export function linkedinScanPlanHash(scopeKey: string, policyHash: string, plan: LinkedinScanPlan) {
  return stableJsonHash({ scopeKey, policyHash, plan: normalizedLinkedinScanPlan(plan) });
}
