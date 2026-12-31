import { describe, expect, it } from "vitest";
import { fitBand, formatDate, humanize, makeDedupeKey, normalizeDedupePart, roleName, slugify } from "../src/lib/format";

describe("job normalization", () => {
  it("deduplicates cosmetic company and location differences", () => {
    expect(makeDedupeKey("Example GmbH", "Senior Program Manager", "Prague, Czechia"))
      .toBe(makeDedupeKey("Example", "Senior  Program Manager", "Prague–Central"));
  });

  it("reads past a way of working to the city, and leaves every other location's key as it was", () => {
    const key = (location: string | null) => makeDedupeKey("Example", "Design Lead", location).slice("example::design lead::".length);
    expect(["Hybrid - London", "On-site: Leeds, UK", "Remote/Hybrid – York", "Hybrid - Saint-Denis"].map(key)).toEqual(["hybrid london", "on site leeds uk", "remote hybrid york", "hybrid saint denis"]);
    expect(new Set(["Hybrid - 東京", "Hybrid - 大阪", "On-site - 大阪", "On site, 東京"].map(key)).size).toBe(4);
    expect(["London, UK", "London (Hybrid)", "Hybrid", "On-site", "Remote - UK", "Hybridge, UK", null].map(key)).toEqual(["london", "london hybrid", "hybrid", "on", "remote", "hybridge", ""]);
  });

  it("normalizes accents and legal suffixes", () => {
    expect(normalizeDedupePart("Škoda Auto a.s.")).toBe("skoda auto");
    expect(slugify("R&D / Safety — Europe")).toBe("r-and-d-safety-europe");
  });
});

describe("presentation rules", () => {
  it("uses dd/mm/yyyy dates", () => expect(formatDate("2026-07-31T12:00:00Z")).toBe("31/07/2026"));
  it("maps the agreed fit bands", () => {
    expect(fitBand(80)).toBe("Strong fit");
    expect(fitBand(60)).toBe("Worth a review");
    expect(fitBand(40)).toBe("Possible with caveats");
    expect(fitBand(39)).toBe("Low fit");
  });
});

describe("stored codes in plain words", () => {
  it("writes names the way people write them", () => {
    expect(humanize("linkedin_signin_cancelled")).toBe("LinkedIn sign-in cancelled");
    expect(humanize("cv_tailoring_proposed")).toBe("CV tailoring proposed");
    expect(humanize("search_review")).toBe("Search review");
    expect(humanize("recruiter_screening")).toBe("Recruiter screening");
  });

  it("leaves other words alone and an empty code empty", () => {
    expect(humanize("discovery")).toBe("Discovery");
    expect(humanize(null)).toBe("");
  });
});

describe("role names", () => {
  it("names a role by its title and, when known, its company", () => {
    expect(roleName("Service Experience Lead", "Quayside Mutual")).toBe("Service Experience Lead · Quayside Mutual");
    expect(roleName("Service Experience Lead", null)).toBe("Service Experience Lead");
    expect(roleName("Service Experience Lead")).toBe("Service Experience Lead");
  });
});
