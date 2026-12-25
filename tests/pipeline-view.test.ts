import { describe, expect, it } from "vitest";
import { passesFitFilter } from "../src/lib/pipeline-view";

describe("Pipeline fit filter", () => {
  it("keeps unscored roles, as Home counts them, and hides scores below the minimum", () => {
    expect(passesFitFilter(null, 60)).toBe(true);
    expect(passesFitFilter(null, 0)).toBe(true);
    expect(passesFitFilter(60, 60)).toBe(true);
    expect(passesFitFilter(59, 60)).toBe(false);
    expect(passesFitFilter(0, 0)).toBe(true);
  });
});
