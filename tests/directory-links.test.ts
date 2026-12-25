import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/lib/actions", () => ({ addAgency: vi.fn(), addWatchlistSource: vi.fn(), removeWatchlistSource: vi.fn(), updateAgency: vi.fn(), updateWatchlistSource: vi.fn() }));
import { withScheme } from "@/components/directory";

describe("a link typed in Add source or Add agency", () => {
  it("gets https:// when typed without a scheme", () => {
    expect(withScheme("job-boards.greenhouse.io/northwind")).toBe("https://job-boards.greenhouse.io/northwind");
    expect(withScheme("  northwind.example/careers ")).toBe("https://northwind.example/careers");
  });

  it("keeps a link that has a scheme, and an empty field", () => {
    expect(withScheme("https://northwind.example/careers")).toBe("https://northwind.example/careers");
    expect(withScheme("HTTP://northwind.example")).toBe("HTTP://northwind.example");
    expect(withScheme("")).toBe("");
    expect(withScheme("   ")).toBe("   ");
  });

  it("completes a site with a port, a link that starts with // and a site's name in another script", () => {
    expect(withScheme("northwind.example:8443/jobs")).toBe("https://northwind.example:8443/jobs");
    expect(withScheme("//northwind.example/careers")).toBe("https://northwind.example/careers");
    expect(withScheme("northwind.example/jobs?team=a@b:c")).toBe("https://northwind.example/jobs?team=a@b:c");
    expect(withScheme("müller-werke.example/karriere")).toBe("https://müller-werke.example/karriere");
    expect(withScheme("WWW.Northwind.Example")).toBe("https://WWW.Northwind.Example");
  });

  it("leaves an email address, a link of another kind and text with a space as typed", () => {
    // With https:// in front, the first two would be web addresses that pass every check and save.
    for (const typed of ["mailto:recruiter@northwind.example", "recruiter@northwind.example", "tel:+442070000000", "http:northwind.example", "javascript:alert(1)", "localhost:3000", "northwind careers", "see northwind.example"]) {
      expect(withScheme(typed)).toBe(typed);
    }
  });

  it("leaves anything that does not start with a site's name as typed", () => {
    // Each of these became a web address that saved: a missed colon, a path, a name, a word, a number.
    for (const typed of ["https//northwind.example", "/careers", "Northwind", "N/A", "none", "localhost", "localhost/jobs", "//recruiter@northwind.example", "12345", "12.50", "192.168.1.10:3000/jobs",
      "northwind.example.", ".northwind.example", "northwind..example", "northwind.example:jobs", "northwind.example\\jobs", "user:secret@northwind.example", "[::1]:3000"]) {
      expect(withScheme(typed)).toBe(typed);
    }
  });
});
