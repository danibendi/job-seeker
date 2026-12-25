/** Pipeline's stage, fit filter and list/board choice, as its address records them. */
export type PipelineView = { stage: string; min: number; view: "list" | "board" };

/**
 * A role without a fit score passes any minimum: its fit is unknown, not low, and Home counts it
 * among the roles to review (getTodayData's visibleFilter).
 */
export function passesFitFilter(fitScore: number | null, min: number) {
  return fitScore === null || fitScore >= min;
}

/**
 * Reads Pipeline's view from its address. A link to To review without `min` uses the search's
 * minimum fit score; any other stage without `min` shows every fit.
 */
export function pipelineViewFromSearch(params: { get(name: string): string | null }, minimumFitScore: number): PipelineView {
  const stage = params.get("stage") || "active";
  const raw = params.get("min");
  const requested = raw == null ? NaN : Number(raw);
  const min = Number.isInteger(requested) && requested >= 0 && requested <= 100 ? requested : (stage === "sourced" ? minimumFitScore : 0);
  return { stage, min, view: params.get("view") === "board" ? "board" : "list" };
}

/** The query string (without `?`) that pipelineViewFromSearch reads back as the same view. */
export function pipelineSearch({ stage, min, view }: PipelineView) {
  const params = new URLSearchParams();
  if (stage !== "active") params.set("stage", stage);
  // On To review a missing `min` means the search's minimum, so Any (0) has to be written out.
  if (min > 0 || stage === "sourced") params.set("min", String(min));
  if (view === "board") params.set("view", "board");
  return params.toString();
}
