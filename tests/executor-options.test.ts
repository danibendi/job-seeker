import { describe, expect, it } from "vitest";
import { selectableExecutors, supportedExecutor } from "../src/lib/executor-options";

describe("executor choices", () => {
  it("offers only Codex unless the installation lists others", () => {
    expect(selectableExecutors({})).toEqual(["codex"]);
    expect(selectableExecutors({ COMPASS_SELECTABLE_EXECUTORS: "hermes, codex, bogus" })).toEqual(["hermes", "codex"]);
    expect(selectableExecutors({ COMPASS_SELECTABLE_EXECUTORS: " , " })).toEqual(["codex"]);
  });

  it("reads a stored Hermes or API choice as the supported default and keeps 'not chosen yet'", () => {
    expect(supportedExecutor("hermes", ["codex"])).toBe("codex");
    expect(supportedExecutor("api", ["codex"])).toBe("codex");
    expect(supportedExecutor("codex", ["codex"])).toBe("codex");
    expect(supportedExecutor("unassigned", ["codex"])).toBe("unassigned");
    expect(supportedExecutor(undefined, ["codex"])).toBe("unassigned");
    expect(supportedExecutor("hermes", ["hermes", "codex"])).toBe("hermes");
  });
});
