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
});
