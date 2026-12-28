import { describe, expect, it } from "vitest";
import { ashbyPostingHtml, classifyPostingPage, inspectStaticVacancyHtml } from "../src/lib/public-source-fetch";
import { assistantRoleId, comparableTitle, companyMatchesSite, titleOnlyRoleId, isLinkedInUrl, jobBoardFromHtml, jobBoardFromUrl, jobBoardsFromHtml, JobListFormatError, listCoverageGap, MAX_BOARDS_PER_PAGE, MAX_LISTED_ROLES, parseJobList } from "../src/lib/watchlist-sources";

describe("full-list sites are recognised by address", () => {
  it("reads Greenhouse, Lever and Ashby boards and their job pages as the board's list", () => {
    expect(jobBoardFromUrl("https://job-boards.greenhouse.io/Northwind")).toEqual({ system: "greenhouse", board: "northwind", listUrl: "https://boards-api.greenhouse.io/v1/boards/northwind/jobs", key: "greenhouse:northwind" });
    expect(jobBoardFromUrl("https://boards.greenhouse.io/northwind/jobs/4012345")?.board).toBe("northwind");
    expect(jobBoardFromUrl("https://boards.greenhouse.io/embed/job_board?for=northwind")?.board).toBe("northwind");
    expect(jobBoardFromUrl("https://boards-api.greenhouse.io/v1/boards/northwind/jobs")?.board).toBe("northwind");
    expect(jobBoardFromUrl("https://jobs.lever.co/northwind/6a1f-uuid")).toEqual({ system: "lever", board: "northwind", listUrl: "https://api.lever.co/v0/postings/northwind?mode=json", key: "lever:northwind" });
    expect(jobBoardFromUrl("https://jobs.eu.lever.co/northwind")).toMatchObject({ listUrl: "https://api.eu.lever.co/v0/postings/northwind?mode=json", key: "lever-eu:northwind" });
    expect(jobBoardFromUrl("https://jobs.ashbyhq.com/Northwind/0d9c-uuid")).toEqual({ system: "ashby", board: "Northwind", listUrl: "https://api.ashbyhq.com/posting-api/job-board/Northwind", key: "ashby:northwind" });
  });

  it("leaves other systems, embed scripts without a board and unknown hosts to the assistant", () => {
    for (const url of ["https://careers.northwind.example/jobs", "https://boards.greenhouse.io/embed/job_board", "https://northwind.wd3.myworkdayjobs.com/External", "https://apply.workable.com/northwind/", "not a url", "ftp://jobs.lever.co/northwind",
      "https://api.lever.co/v0/postings/%E0%A4%A", "https://api.ashbyhq.com/posting-api/job-board/%E0%A4%A", "https://jobs.ashbyhq.com/%E0%A4%A"]) {
      expect(jobBoardFromUrl(url), url).toBeNull();
    }
  });

  it("finds the board a careers page links to or embeds, preferring the most linked one", () => {
    const page = `<a href="https://jobs.ashbyhq.com/northwind">All roles</a><a href="https://jobs.ashbyhq.com/northwind/abc">Designer</a>
      <a href="https://boards.greenhouse.io/oldboard">Old board</a><script>load("https://boards.greenhouse.io/embed/job_board/js?for=oldboard&amp;b=1")</script>`;
    expect(jobBoardFromHtml(page, "https://northwind.example/careers")?.system).toBe("ashby");
    expect(jobBoardFromHtml(`<script src="https://boards.greenhouse.io/embed/job_board/js?for=northwind"></script>`, "https://northwind.example/careers")?.board).toBe("northwind");
    expect(jobBoardFromHtml("<p>No board here</p>", "https://northwind.example/careers")).toBeNull();
    // Every board a page links to is read, so roles split across boards are all counted.
    expect(jobBoardsFromHtml(page, "https://northwind.example/careers").map((board) => board.key)).toEqual(["ashby:northwind", "greenhouse:oldboard"]);
    // Unquoted and scheme-relative links count too, so a second board is never missed.
    expect(jobBoardsFromHtml(`<a href="https://boards.greenhouse.io/northwind">A</a><a href=//jobs.lever.co/northwind>B</a>`, "https://northwind.example/careers").map((board) => board.key))
      .toEqual(["greenhouse:northwind", "lever:northwind"]);
    // The same slug on Lever's global and EU sites is two boards.
    expect(jobBoardsFromHtml(`<a href="https://jobs.lever.co/acme">A</a><a href="https://jobs.eu.lever.co/acme">B</a>`, "https://acme.example/").map((board) => board.key)).toEqual(["lever:acme", "lever-eu:acme"]);
  });
});

describe("job lists are parsed into stable roles", () => {
  it("keeps each system's ID, title, place and HTTPS link, and drops unlisted, malformed and repeated roles", () => {
    expect(parseJobList("greenhouse", { jobs: [
      { id: 101, title: " Design  Lead ", location: { name: "London" }, absolute_url: "https://job-boards.greenhouse.io/northwind/jobs/101#apply" },
      { id: 101, title: "Duplicate", location: { name: "London" }, absolute_url: "https://job-boards.greenhouse.io/northwind/jobs/101" },
      { id: 102, title: "No link" },
    ] })).toEqual({ roles: [{ externalId: "101", title: "Design Lead", location: "London", url: "https://job-boards.greenhouse.io/northwind/jobs/101" }], unreadable: 1 });
    expect(parseJobList("lever", [{ id: "a1", text: "Service Designer", categories: { location: "Amsterdam", allLocations: ["Amsterdam", "Remote"] }, hostedUrl: "https://jobs.lever.co/northwind/a1" }]).roles)
      .toEqual([{ externalId: "a1", title: "Service Designer", location: "Amsterdam; Remote", url: "https://jobs.lever.co/northwind/a1" }]);
    // Unlisted postings are left out on purpose; a posting without an id falls back to its link.
    expect(parseJobList("ashby", { jobs: [
      { id: "b1", title: "Design Ops", location: "Remote - Europe", secondaryLocations: [{ location: "London" }], isListed: true, jobUrl: "https://jobs.ashbyhq.com/northwind/b1" },
      { id: "b2", title: "Hidden", location: "London", isListed: false, jobUrl: "https://jobs.ashbyhq.com/northwind/b2" },
      { title: "No id", location: "London", jobUrl: "https://jobs.ashbyhq.com/northwind/b4" },
      { id: "b3", title: "Plain HTTP", location: "London", jobUrl: "http://jobs.ashbyhq.com/northwind/b3" },
    ] })).toEqual({ roles: [
      { externalId: "b1", title: "Design Ops", location: "Remote - Europe; London", url: "https://jobs.ashbyhq.com/northwind/b1" },
      { externalId: "b4", title: "No id", location: "London", url: "https://jobs.ashbyhq.com/northwind/b4" },
    ], unreadable: 1 });
  });

  it("counts roles cut at the size cap as unread, so the list is not called complete", () => {
    const jobs = Array.from({ length: MAX_LISTED_ROLES + 2 }, (_, index) => ({ id: index + 1, title: `Role ${index}`, location: { name: "London" }, absolute_url: `https://job-boards.greenhouse.io/northwind/jobs/${index + 1}` }));
    const parsed = parseJobList("greenhouse", { jobs });
    expect(parsed.roles).toHaveLength(MAX_LISTED_ROLES);
    expect(parsed.unreadable).toBe(2);
  });

  it("treats an entry PostgreSQL cannot store as unreadable instead of failing the batch", () => {
    expect(parseJobList("greenhouse", { jobs: [
      { id: 1, title: "Design\u0000Lead", location: { name: "London" }, absolute_url: "https://job-boards.greenhouse.io/northwind/jobs/1" },
      { id: 2, title: "Service Designer", location: { name: "London" }, absolute_url: "https://job-boards.greenhouse.io/northwind/jobs/2" },
      { id: 3, title: "Design Ops", location: { name: "Lon\u0000don" }, absolute_url: "https://job-boards.greenhouse.io/northwind/jobs/3" },
    ] })).toMatchObject({ roles: [{ externalId: "2" }], unreadable: 2 });
  });

  it("refuses a response that is not the system's list shape", () => {
    expect(() => parseJobList("greenhouse", [])).toThrow(JobListFormatError);
    expect(() => parseJobList("lever", { jobs: [] })).toThrow(JobListFormatError);
  });

  it("keeps a title-only role the same when a re-read lists its places in another order", () => {
    expect(titleOnlyRoleId("Senior  Data Analyst, Firefox", "Remote UK, Remote Germany")).toBe(titleOnlyRoleId("senior data analyst, firefox", "Remote Germany; Remote UK"));
    expect(titleOnlyRoleId("Field Marketing Manager", "Remote UK")).not.toBe(titleOnlyRoleId("Field Marketing Manager", "Remote France"));
    expect(titleOnlyRoleId("Designer", null)).toBe("title:designer|");
  });

  it("reduces roles the assistant reports to stable links and skips LinkedIn", () => {
    expect(assistantRoleId("https://careers.northwind.example/jobs/42/?utm_source=x&gh_src=y&team=design#top")).toBe("https://careers.northwind.example/jobs/42?team=design");
    expect(assistantRoleId("http://careers.northwind.example/jobs/42")).toBeNull();
    expect(isLinkedInUrl("https://www.linkedin.com/jobs/view/123")).toBe(true);
    expect(isLinkedInUrl("https://careers.northwind.example")).toBe(false);
  });
});

describe("what counts as a complete list", () => {
  it("names every board found but not read, including boards over the cap, and unreadable entries", () => {
    expect(listCoverageGap(1, 1, 0, 0)).toBeNull();
    expect(listCoverageGap(MAX_BOARDS_PER_PAGE + 1, MAX_BOARDS_PER_PAGE, 0, 0)).toBe("1 of the site's 4 job lists was not read");
    expect(listCoverageGap(2, 2, 1, 3)).toBe("1 of the site's 2 job lists was not read; 3 roles in the list could not be read");
  });

  it("ties a saved job to a Watchlist site only through the site's own employer", () => {
    expect(companyMatchesSite("Mozilla Corporation", { label: "Mozilla careers", url: "https://www.mozilla.org/en-US/careers/listings/" })).toBe(true);
    expect(companyMatchesSite("OpenTable", { label: "Restaurant platform jobs", url: "https://job-boards.greenhouse.io/opentable" })).toBe(true);
    expect(companyMatchesSite("Northwind Labs", { label: "Mozilla careers", url: "https://www.mozilla.org/careers" })).toBe(false);
    // A whole part of the address, not a substring of it.
    expect(companyMatchesSite("Acme", { label: "Acmeology careers", url: "https://careers.acmeology.example/jobs" })).toBe(false);
    // The label must name the employer itself, not a longer name that contains it.
    expect(companyMatchesSite("Acme", { label: "Acme Analytics careers", url: "https://careers.acme-analytics.example/jobs" })).toBe(false);
    expect(companyMatchesSite("Acme Analytics Ltd", { label: "Acme Analytics careers", url: "https://careers.acme-analytics.example/jobs" })).toBe(true);
    // Only legal forms are dropped; "Labs" or "Group" is part of a different name.
    expect(companyMatchesSite("Acme", { label: "Acme Labs careers", url: "https://careers.acme-labs.example/jobs" })).toBe(false);
    expect(companyMatchesSite("Acme Labs", { label: "Acme Labs careers", url: "https://careers.acme-labs.example/jobs" })).toBe(true);
    // A job-board provider's own host, a top-level domain or a path word never names the employer.
    expect(companyMatchesSite("Greenhouse", { label: "Northwind jobs", url: "https://boards.greenhouse.io/northwind" })).toBe(false);
    expect(companyMatchesSite("IO", { label: "Northwind jobs", url: "https://jobs.lever.co/northwind" })).toBe(false);
    expect(companyMatchesSite("Northwind", { label: "Design roles", url: "https://boards.greenhouse.io/northwind" })).toBe(true);
    // Nor does a provider address whose board cannot be recognised.
    expect(companyMatchesSite("Greenhouse", { label: "Design roles", url: "https://boards.greenhouse.io/embed/job_board" })).toBe(false);
    expect(companyMatchesSite("Ashby", { label: "Design roles", url: "https://jobs.ashbyhq.com/" })).toBe(false);
    // The site's own domain name counts even when it is a generic word; generic subdomains in front of it do not.
    expect(companyMatchesSite("Talent", { label: "Engineering opportunities", url: "https://talent.example/careers" })).toBe(true);
    expect(companyMatchesSite("Careers", { label: "Engineering opportunities", url: "https://careers.acme.example/" })).toBe(false);
    expect(companyMatchesSite("Acme", { label: "Engineering opportunities", url: "https://careers.acme.co.uk/" })).toBe(true);
    expect(companyMatchesSite("Co", { label: "Engineering opportunities", url: "https://careers.acme.co.uk/" })).toBe(false);
    expect(companyMatchesSite("Listings", { label: "Mozilla careers", url: "https://www.mozilla.org/en-US/careers/listings/" })).toBe(false);
    expect(comparableTitle("C# Engineer")).not.toBe(comparableTitle("C++ Engineer"));
    expect(comparableTitle("  Senior  Designer ")).toBe(comparableTitle("senior designer"));
  });
});

describe("Ashby job pages", () => {
  const page = (posting: Record<string, unknown>) => `<html><body><div id="root">window.__appData = {"posting":{"title":"Decoy"}}</div><script nonce="x">
      window.__appData = ${JSON.stringify({ organization: { name: "Northwind" }, posting: { id: "0d9c", ...posting } })};
    window.__other = {"a":"}"};</script></body></html>`;
  const url = new URL("https://jobs.ashbyhq.com/northwind/0d9c");
  const description = `<h2>About the role</h2><p>${"Lead design operations across product teams. ".repeat(12)}</p><h2>Requirements</h2><p>${"Experience running design programmes and rituals. ".repeat(12)}</p>`;

  it("inspects the posting from the page's data block, with an apply signal only while it takes applications", () => {
    const now = new Date("2026-12-02T18:00:00Z");
    const listed = ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: true, locationName: "London", descriptionHtml: description, applicationDeadline: null }), url, now);
    expect(listed).not.toBeNull();
    expect(inspectStaticVacancyHtml(listed!, "Design Operations Lead", "Northwind").applySignal).toBe(true);
    // An unlisted posting is left off the job board but takes applications through its own
    // link (Ashby's posting API says so), so it is inspected like a listed one.
    const unlisted = ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: false, locationName: "London", descriptionHtml: description }), url, now);
    expect(inspectStaticVacancyHtml(unlisted!, "Design Operations Lead", "Northwind").applySignal).toBe(true);
    // A closed posting is refused outright, whatever its description says about applying.
    const inviting = `${description}<p>We encourage everyone to apply. Apply now through the form below.</p>`;
    for (const text of [description, inviting]) {
      for (const deadline of ["2020-01-01", "2026-12-02T09:00:00Z"]) {
        expect(() => ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: false, descriptionHtml: text, applicationDeadline: deadline }), url, now), deadline).toThrow(/no longer accepting applications/);
        expect(() => ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: true, descriptionHtml: text, applicationDeadline: deadline }), url, now), deadline).toThrow(/no longer accepting applications/);
      }
    }
    const today = ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: true, descriptionHtml: description, applicationDeadline: "2026-12-02" }), url, now);
    expect(inspectStaticVacancyHtml(today!, "Design Operations Lead", "Northwind").applySignal).toBe(true);
    // Data that says neither listed nor closed is refused too: such a posting is never saved
    // on the strength of its own wording, which would otherwise pass as a way to apply.
    for (const posting of [{}, { isListed: true, applicationDeadline: "" }, { isListed: true, applicationDeadline: "soon" }, { isListed: "yes" }, { isListed: true, applicationDeadline: "2026-02-30" }]) {
      for (const text of [description, inviting]) {
        expect(() => ashbyPostingHtml(page({ title: "Design Operations Lead", descriptionHtml: text, ...posting }), url, now), JSON.stringify(posting)).toThrow(/does not say whether it is accepting applications/);
      }
    }
    // The same wording on an open posting changes nothing.
    expect(inspectStaticVacancyHtml(ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: true, descriptionHtml: inviting }), url, now)!, "Design Operations Lead", "Northwind").applySignal).toBe(true);
    // The posting must be the one the address names.
    expect(ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: true, descriptionHtml: description }), new URL("https://jobs.ashbyhq.com/northwind/other"), now)).toBeNull();
    expect(ashbyPostingHtml("<html>No data</html>")).toBeNull();
  });

  it("re-checks a saved Ashby role from the same data block, so a listed posting is seen open", () => {
    const now = new Date("2026-12-02T18:00:00Z");
    const check = (posting: Record<string, unknown>, at = url, title = "Design Operations Lead") =>
      classifyPostingPage({ status: 200, contentType: "text/html", html: page({ descriptionHtml: description, ...posting }), redirected: false, url: at }, title, now);
    expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: null })).toBe("open");
    expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: "2026-12-02" })).toBe("open");
    // Unlisted only means the board leaves it out: it still takes applications through this
    // address. A closed Ashby posting is no longer served at all (HTTP 404, below).
    expect(check({ title: "Design Operations Lead", isListed: false })).toBe("open");
    expect(check({ title: "Design Operations Lead", isListed: false, applicationDeadline: "2026-12-02" })).toBe("open");
    // Past its deadline: the posting this address names takes no applications.
    expect(check({ title: "Design Operations Lead", isListed: false, applicationDeadline: "2020-01-01" })).toBe("closed");
    expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: "2020-01-01" })).toBe("closed");
    expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: "2026-12-02T09:00:00Z" })).toBe("closed");
    // A live role is never archived on data that does not say it is closed: a
    // posting that omits isListed, or whose deadline is not a date, proves nothing.
    expect(check({ title: "Design Operations Lead" })).toBe("unknown");
    expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: "" })).toBe("unknown");
    expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: "to be confirmed" })).toBe("unknown");
    expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: "2026-13-45" })).toBe("unknown");
    expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: 20261202 })).toBe("unknown");
    expect(check({ title: "Design Operations Lead", isListed: "true" })).toBe("unknown");
    // A deadline counts only when it is a date or zoned timestamp that exists. What a lenient
    // parser would accept (30 February, "0", 29 February in a common year) decides nothing.
    for (const deadline of ["2026-02-30", "0", "2027-02-29T09:00:00Z", "2026-12-02T09:00:00", "2026-12-02 09:00:00Z", "2026-12-02T24:00:00Z", "2026-12-02T09:60:00Z", "2026-12-02T09:00:00+24:00", "Dec 1, 2026", "20261201", "2026-12-1"]) {
      expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: deadline }), deadline).toBe("unknown");
    }
    // Dates and timestamps that do exist are compared exactly, zone and fraction included.
    for (const [deadline, outcome] of [
      ["2024-02-29", "closed"], ["2028-02-29T09:00:00Z", "open"], ["2026-12-02T17:59:59.999Z", "closed"], ["2026-12-02T18:00:00.001Z", "open"],
      ["2026-12-02T19:30:00+02:00", "closed"], ["2026-12-03T00:30:00+02:00", "open"], ["2026-12-02T13:30:00-05:00", "open"], ["2026-12-02T18:30Z", "open"],
      // Finer than a millisecond: still ahead until that instant has passed, and exactly now is passed.
      ["2026-12-02T18:00:00.0009Z", "open"], ["2026-12-02T18:00:00.000000001Z", "open"], ["2026-12-02T17:59:59.9999Z", "closed"], ["2026-12-02T18:00:00.000000Z", "closed"],
    ] as const) {
      expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: deadline }), deadline).toBe(outcome);
    }
    // Past a dated deadline is closed whatever the other field says; being unlisted
    // does not stand in for a deadline that cannot be read.
    expect(check({ title: "Design Operations Lead", isListed: false, applicationDeadline: "" })).toBe("unknown");
    expect(check({ title: "Design Operations Lead", applicationDeadline: "2020-01-01" })).toBe("closed");
    expect(check({ title: "Design Operations Lead", isListed: true, applicationDeadline: "2026-12-03T09:00:00Z" })).toBe("open");
    // A listed posting that no longer carries the saved title, another posting's
    // data, or a page without the data block proves nothing: the role stays.
    expect(check({ title: "Brand Designer", isListed: true })).toBe("unknown");
    expect(check({ title: "Design Operations Lead", isListed: false }, new URL("https://jobs.ashbyhq.com/northwind/other"))).toBe("unknown");
    expect(classifyPostingPage({ status: 200, contentType: "text/html", html: "<html><body><div id=\"root\"></div></body></html>", redirected: false, url }, "Design Operations Lead", now)).toBe("unknown");
    // Without the address, or on another host, the raw page is judged as before.
    expect(classifyPostingPage({ status: 200, contentType: "text/html", html: page({ title: "Design Operations Lead", isListed: true, descriptionHtml: description }), redirected: false }, "Design Operations Lead", now)).toBe("unknown");
    expect(check({ title: "Design Operations Lead", isListed: true }, new URL("https://careers.example/northwind/0d9c"))).toBe("unknown");
    expect(classifyPostingPage({ status: 404, contentType: "text/html", html: "", redirected: false, url }, "Design Operations Lead", now)).toBe("closed");
  });
});
