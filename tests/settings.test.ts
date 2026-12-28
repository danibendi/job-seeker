import { describe, expect, it } from "vitest";
import { DEFAULT_SEARCH_SETTINGS, SEARCH_FORM_FIELDS, cutText, effectiveSearchPolicy, generalSettingsMessage, normalizeLocations, normalizeRemote, normalizeRemoteSearchLocations, normalizeSchedule, parseList, scheduleSummary, searchFormValues, uniqueTokens } from "../src/lib/settings";

describe("settings", () => {
  it("parses comma, semicolon, and newline separated lists without duplicates", () => {
    expect(parseList("Prague, Brno\nBudapest; Prague ,")).toEqual(["Prague", "Brno", "Budapest"]);
    expect(parseList(undefined)).toEqual([]);
  });

  it("keeps tokens unique, trimmed, and bounded", () => {
    expect(uniqueTokens([" TPM ", "tpm", "", "Head of validation"], 5)).toEqual(["TPM", "Head of validation"]);
    expect(uniqueTokens(["a", "b", "c"], 2)).toEqual(["a", "b"]);
  });

  it("cuts a long entry without keeping half of an emoji", () => {
    // A pair that fits stays whole; one that would cross the limit is dropped, not split.
    expect(cutText("abc😀", 5)).toBe("abc😀");
    expect(cutText("abcd😀", 5)).toBe("abcd");
    expect(uniqueTokens(["abcd😀x", "abc 😀x"], 5, 5)).toEqual(["abcd", "abc"]);
    const city = `${"x".repeat(79)}😀`;
    const places = [normalizeLocations([{ city, country: "GB", radiusKm: 10 }])[0].city, normalizeRemoteSearchLocations([{ city, country: "GB" }])[0].city];
    expect(places).toEqual(["x".repeat(79), "x".repeat(79)]);
    // What PostgreSQL would refuse in a JSON column: an escaped lone surrogate.
    expect(JSON.stringify([...places, ...uniqueTokens([`${"y".repeat(119)}😀`], 5)])).not.toMatch(/\\ud[89ab]/i);
  });

  it("rebuilds a What to look for field only when its own saved value changes", () => {
    const base = { ...DEFAULT_SEARCH_SETTINGS, targetRoles: ["Design lead"] };
    const rebuilt = (settings: typeof base) => SEARCH_FORM_FIELDS.filter((field) => JSON.stringify(searchFormValues(settings)[field]) !== JSON.stringify(searchFormValues(base)[field]));
    expect(Object.keys(searchFormValues(base)).sort()).toEqual([...SEARCH_FORM_FIELDS].sort());
    expect(rebuilt({ ...base, schedule: { ...base.schedule, enabled: !base.schedule.enabled }, followUpDays: base.followUpDays + 1, workModes: ["remote"] })).toEqual([]);
    expect(rebuilt({ ...base, targetRoles: ["Design lead", "Service designer"] })).toEqual(["targetRoles"]);
    expect(rebuilt({ ...base, minimumFitScore: base.minimumFitScore + 5 })).toEqual(["minimumFitScore"]);
    expect(rebuilt({ ...base, notesMd: "Mostly remote" })).toEqual(["notesMd"]);
    expect(rebuilt({ ...base, languages: ["English"], excludedCompanies: ["Northwind"], excludedKeywords: ["Unpaid"] })).toEqual(["languages", "excludedCompanies", "excludedKeywords"]);
  });

  it("normalises stored JSON defensively", () => {
    expect(normalizeLocations([{ city: "Prague", country: "cz", radiusKm: "40" }, { city: "", country: "CZ" }, { city: "Prague", country: "CZ" }])).toEqual([{ city: "Prague", country: "CZ", radiusKm: 40 }]);
    expect(normalizeRemote({ enabled: true, countries: ["cz", "XX1"], includeWorldwide: "yes" })).toEqual({ enabled: true, countries: ["CZ"], searchLocations: [], includeWorldwide: true, includeUnspecified: false });
    expect(normalizeRemoteSearchLocations([
      { city: " Prague ", country: "cz" },
      { city: "prague", countryCode: "CZ" },
      { city: "", country: "CZ" },
      { city: "Berlin", country: "DEU" },
    ])).toEqual([{ city: "Prague", country: "CZ" }]);
    expect(normalizeSchedule({ frequency: "weekly", time: "25:00", days: ["fri", "mon", "nope"], maxJobs: 500 })).toEqual({ enabled: false, frequency: "weekly", time: "09:00", days: ["mon"], maxJobs: 100 });
    expect(normalizeSchedule(null)).toEqual(DEFAULT_SEARCH_SETTINGS.schedule);
  });

  it("summarises the schedule for the activity screen", () => {
    expect(scheduleSummary({ enabled: false, frequency: "daily", time: "09:00", days: [], maxJobs: 15 }, "Europe/Prague")).toBe("Paused");
    expect(scheduleSummary({ enabled: true, frequency: "custom", time: "08:30", days: ["mon", "thu"], maxJobs: 15 }, "Europe/Prague")).toBe("Mon, Thu · 08:30 Prague");
  });

  it("builds one structured fit policy while excluding operational schedule fields", () => {
    const policy = effectiveSearchPolicy({
      ...DEFAULT_SEARCH_SETTINGS,
      minimumFitScore: 70,
      targetRoles: ["Technical programme manager"],
      languages: ["English"],
      locations: [{ city: "Prague", country: "CZ", radiusKm: 50 }],
      remote: { enabled: true, countries: ["CZ", "IL"], searchLocations: [{ city: "Brno", country: "CZ" }], includeWorldwide: true, includeUnspecified: false },
      notesMd: "Prefer safety-critical programmes.",
    });
    expect(policy).toMatchObject({
      schemaVersion: 1,
      minimumFitScore: 70,
      office: { locations: [{ city: "Prague", countryCode: "CZ", radiusKm: 50 }] },
      remote: {
        eligibleCountryCodes: ["CZ", "IL"],
        searchLocations: [{ city: "Brno", countryCode: "CZ" }],
        includeWorldwide: true,
        includeUnspecified: false,
      },
      additionalRequirements: { scope: "semantic_role_fit_only", values: ["Prefer safety-critical programmes."] },
    });
    expect(policy).not.toHaveProperty("schedule");
    expect(policy).not.toHaveProperty("followUpDays");
  });

  it("falls back to office locations for legacy remote settings without changing eligibility", () => {
    const settings = {
      ...DEFAULT_SEARCH_SETTINGS,
      locations: [
        { city: "Prague", country: "CZ", radiusKm: 50 },
        { city: "prague", country: "CZ", radiusKm: 10 },
      ],
      remote: normalizeRemote({
        enabled: true,
        countries: ["IL"],
        includeWorldwide: false,
        includeUnspecified: false,
      }),
    };

    expect(effectiveSearchPolicy(settings).remote).toEqual({
      enabled: true,
      eligibleCountryCodes: ["IL"],
      searchLocations: [{ city: "Prague", countryCode: "CZ" }],
      includeWorldwide: false,
      includeUnspecified: false,
    });
  });

});

describe("general settings message", () => {
  const before = { timeZone: "Europe/London", followUpDays: 7, target: { applicationsTarget: 3, conversationsTarget: 2 } };
  const same = { timeZone: "Europe/London", followUpDays: 7, applicationsTarget: 3, conversationsTarget: 2 };

  it("names only what the save changed", () => {
    expect(generalSettingsMessage(before, { ...same, applicationsTarget: 5 })).toBe("Updated the weekly goals.");
    expect(generalSettingsMessage(before, { ...same, conversationsTarget: 4 })).toBe("Updated the weekly goals.");
    expect(generalSettingsMessage(before, { ...same, timeZone: "Europe/Prague" })).toBe("Updated the time zone.");
    expect(generalSettingsMessage(before, { ...same, followUpDays: 10 })).toBe("Updated the follow-up days.");
    expect(generalSettingsMessage(before, { ...same, applicationsTarget: 5, timeZone: "Europe/Prague" })).toBe("Updated the weekly goals and the time zone.");
    expect(generalSettingsMessage(before, { timeZone: "Europe/Prague", followUpDays: 10, applicationsTarget: 5, conversationsTarget: 2 })).toBe("Updated the weekly goals, the time zone and the follow-up days.");
  });

  it("says it saved when nothing changed, and counts a first weekly goal as a change", () => {
    expect(generalSettingsMessage(before, same)).toBe("Saved general settings.");
    expect(generalSettingsMessage({ ...before, target: null }, same)).toBe("Updated the weekly goals.");
  });
});
