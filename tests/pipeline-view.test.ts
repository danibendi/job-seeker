import { describe, expect, it } from "vitest";
import { passesFitFilter, pipelineQueryFromSearch, pipelineSearch, pipelineViewFromSearch, type PipelineView } from "../src/lib/pipeline-view";

const read = (search: string, minimumFitScore = 60) => pipelineViewFromSearch(new URLSearchParams(search), minimumFitScore);

describe("Pipeline fit filter", () => {
  it("keeps unscored roles, as Home counts them, and hides scores below the minimum", () => {
    expect(passesFitFilter(null, 60)).toBe(true);
    expect(passesFitFilter(null, 0)).toBe(true);
    expect(passesFitFilter(60, 60)).toBe(true);
    expect(passesFitFilter(59, 60)).toBe(false);
    expect(passesFitFilter(0, 0)).toBe(true);
  });
});

describe("Pipeline address", () => {
  it("uses the search's minimum only for a link to To review without min", () => {
    expect(read("stage=sourced")).toEqual({ stage: "sourced", min: 60, view: "list" });
    expect(read("stage=sourced&min=0")).toEqual({ stage: "sourced", min: 0, view: "list" });
    expect(read("stage=closed")).toEqual({ stage: "closed", min: 0, view: "list" });
    expect(read("")).toEqual({ stage: "active", min: 0, view: "list" });
    expect(read("min=150&view=board")).toEqual({ stage: "active", min: 0, view: "board" });
  });

  it("reads back every choice it writes, including Any on To review", () => {
    const views: PipelineView[] = [
      { stage: "sourced", min: 0, view: "list" },
      { stage: "sourced", min: 75, view: "board" },
      { stage: "closed", min: 0, view: "list" },
      { stage: "active", min: 50, view: "list" },
      { stage: "active", min: 0, view: "board" },
    ];
    for (const view of views) expect(read(pipelineSearch(view))).toEqual(view);
    expect(pipelineSearch({ stage: "active", min: 0, view: "list" })).toBe("");
    expect(pipelineSearch({ stage: "sourced", min: 0, view: "list" })).toBe("stage=sourced&min=0");
  });

  it("keeps the search text, so Back from a role returns to the narrowed list", () => {
    const view: PipelineView = { stage: "closed", min: 0, view: "list" };
    const search = pipelineSearch(view, "Fern hollow & co");
    expect(search).toBe("stage=closed&q=Fern+hollow+%26+co");
    expect(pipelineQueryFromSearch(new URLSearchParams(search))).toBe("Fern hollow & co");
    // The view reads back the same with a search text in the address.
    expect(read(search)).toEqual(view);
    // Nothing typed, or only spaces, leaves the address as it was.
    expect(pipelineSearch(view)).toBe("stage=closed");
    expect(pipelineSearch(view, "  ")).toBe("stage=closed");
    expect(pipelineSearch({ stage: "active", min: 0, view: "list" }, "fern")).toBe("q=fern");
    expect(pipelineQueryFromSearch(new URLSearchParams("stage=closed"))).toBe("");
  });
});
