import { describe, expect, it } from "vitest";
import { ashbyPostingHtml, inspectStaticVacancyHtml } from "../src/lib/public-source-fetch";
import { assistantRoleId, isLinkedInUrl, jobBoardFromHtml, jobBoardFromUrl, JobListFormatError, parseJobList } from "../src/lib/watchlist-sources";

describe("full-list sites are recognised by address", () => {
  it("reads Greenhouse, Lever and Ashby boards and their job pages as the board's list", () => {
    expect(jobBoardFromUrl("https://job-boards.greenhouse.io/Northwind")).toEqual({ system: "greenhouse", board: "northwind", listUrl: "https://boards-api.greenhouse.io/v1/boards/northwind/jobs" });
    expect(jobBoardFromUrl("https://boards.greenhouse.io/northwind/jobs/4012345")?.board).toBe("northwind");
    expect(jobBoardFromUrl("https://boards.greenhouse.io/embed/job_board?for=northwind")?.board).toBe("northwind");
    expect(jobBoardFromUrl("https://boards-api.greenhouse.io/v1/boards/northwind/jobs")?.board).toBe("northwind");
    expect(jobBoardFromUrl("https://jobs.lever.co/northwind/6a1f-uuid")).toEqual({ system: "lever", board: "northwind", listUrl: "https://api.lever.co/v0/postings/northwind?mode=json" });
    expect(jobBoardFromUrl("https://jobs.eu.lever.co/northwind")?.listUrl).toBe("https://api.eu.lever.co/v0/postings/northwind?mode=json");
    expect(jobBoardFromUrl("https://jobs.ashbyhq.com/Northwind/0d9c-uuid")).toEqual({ system: "ashby", board: "Northwind", listUrl: "https://api.ashbyhq.com/posting-api/job-board/Northwind" });
  });

  it("leaves other systems, embed scripts without a board and unknown hosts to the assistant", () => {
    for (const url of ["https://careers.northwind.example/jobs", "https://boards.greenhouse.io/embed/job_board", "https://northwind.wd3.myworkdayjobs.com/External", "https://apply.workable.com/northwind/", "not a url", "ftp://jobs.lever.co/northwind"]) {
      expect(jobBoardFromUrl(url), url).toBeNull();
    }
  });

  it("finds the board a careers page links to or embeds, preferring the most linked one", () => {
    const page = `<a href="https://jobs.ashbyhq.com/northwind">All roles</a><a href="https://jobs.ashbyhq.com/northwind/abc">Designer</a>
      <a href="https://boards.greenhouse.io/oldboard">Old board</a><script>load("https://boards.greenhouse.io/embed/job_board/js?for=oldboard&amp;b=1")</script>`;
    expect(jobBoardFromHtml(page, "https://northwind.example/careers")?.system).toBe("ashby");
    expect(jobBoardFromHtml(`<script src="https://boards.greenhouse.io/embed/job_board/js?for=northwind"></script>`, "https://northwind.example/careers")?.board).toBe("northwind");
    expect(jobBoardFromHtml("<p>No board here</p>", "https://northwind.example/careers")).toBeNull();
  });
});

describe("job lists are parsed into stable roles", () => {
  it("keeps each system's ID, title, place and HTTPS link, and drops unlisted, malformed and repeated roles", () => {
    expect(parseJobList("greenhouse", { jobs: [
      { id: 101, title: " Design  Lead ", location: { name: "London" }, absolute_url: "https://job-boards.greenhouse.io/northwind/jobs/101#apply" },
      { id: 101, title: "Duplicate", location: { name: "London" }, absolute_url: "https://job-boards.greenhouse.io/northwind/jobs/101" },
      { id: 102, title: "No link" },
    ] })).toEqual([{ externalId: "101", title: "Design Lead", location: "London", url: "https://job-boards.greenhouse.io/northwind/jobs/101" }]);
    expect(parseJobList("lever", [{ id: "a1", text: "Service Designer", categories: { location: "Amsterdam", allLocations: ["Amsterdam", "Remote"] }, hostedUrl: "https://jobs.lever.co/northwind/a1" }]))
      .toEqual([{ externalId: "a1", title: "Service Designer", location: "Amsterdam; Remote", url: "https://jobs.lever.co/northwind/a1" }]);
    expect(parseJobList("ashby", { jobs: [
      { id: "b1", title: "Design Ops", location: "Remote - Europe", secondaryLocations: [{ location: "London" }], isListed: true, jobUrl: "https://jobs.ashbyhq.com/northwind/b1" },
      { id: "b2", title: "Hidden", location: "London", isListed: false, jobUrl: "https://jobs.ashbyhq.com/northwind/b2" },
      { id: "b3", title: "Plain HTTP", location: "London", jobUrl: "http://jobs.ashbyhq.com/northwind/b3" },
    ] })).toEqual([{ externalId: "b1", title: "Design Ops", location: "Remote - Europe; London", url: "https://jobs.ashbyhq.com/northwind/b1" }]);
  });

  it("refuses a response that is not the system's list shape", () => {
    expect(() => parseJobList("greenhouse", [])).toThrow(JobListFormatError);
    expect(() => parseJobList("lever", { jobs: [] })).toThrow(JobListFormatError);
  });

  it("reduces roles the assistant reports to stable links and skips LinkedIn", () => {
    expect(assistantRoleId("https://careers.northwind.example/jobs/42/?utm_source=x&gh_src=y&team=design#top")).toBe("https://careers.northwind.example/jobs/42?team=design");
    expect(assistantRoleId("http://careers.northwind.example/jobs/42")).toBeNull();
    expect(isLinkedInUrl("https://www.linkedin.com/jobs/view/123")).toBe(true);
    expect(isLinkedInUrl("https://careers.northwind.example")).toBe(false);
  });
});

describe("Ashby job pages", () => {
  const page = (posting: Record<string, unknown>) => `<html><body><div id="root"></div><script>window.__appData = ${JSON.stringify({ organization: { name: "Northwind" }, posting })};
    window.__other = {"a":"}"};</script></body></html>`;
  const description = `<h2>About the role</h2><p>${"Lead design operations across product teams. ".repeat(12)}</p><h2>Requirements</h2><p>${"Experience running design programmes and rituals. ".repeat(12)}</p>`;

  it("inspects the posting from the page's data block, with an apply signal only while it is listed", () => {
    const listed = ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: true, locationName: "London", descriptionHtml: description, applicationDeadline: null }));
    expect(listed).not.toBeNull();
    expect(inspectStaticVacancyHtml(listed!, "Design Operations Lead", "Northwind").applySignal).toBe(true);
    const closed = ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: false, descriptionHtml: description }));
    expect(() => inspectStaticVacancyHtml(closed!, "Design Operations Lead", "Northwind")).toThrow();
    const past = ashbyPostingHtml(page({ title: "Design Operations Lead", isListed: true, descriptionHtml: description, applicationDeadline: "2020-01-01" }));
    expect(() => inspectStaticVacancyHtml(past!, "Design Operations Lead", "Northwind")).toThrow();
    expect(ashbyPostingHtml("<html>No data</html>")).toBeNull();
  });
});
