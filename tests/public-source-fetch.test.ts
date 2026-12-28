import { describe, expect, it } from "vitest";
import { checkPostingStillOpen, classifyPostingPage, inspectStaticVacancyHtml, isGloballyRoutableAddress, verifyPublicSource } from "../src/lib/public-source-fetch";

function vacancyHtml(extra = "") {
  return `<html><head><title>Senior Project Manager at Example Corp</title></head><body><main><h1>Senior Project Manager</h1><p>Example Corp</p><button>Apply now</button><h2>Responsibilities</h2><p>${"Own delivery and coordinate technical stakeholders. ".repeat(20)}</p><h2>Requirements</h2><p>${"Program leadership and software delivery experience. ".repeat(20)}</p>${extra}</main></body></html>`;
}

describe("trusted public source fetch boundaries", () => {
  it("accepts only ordinary globally routable addresses, including mapped-address normalization", () => {
    expect(isGloballyRoutableAddress("8.8.8.8")).toBe(true);
    expect(isGloballyRoutableAddress("2606:4700:4700::1111")).toBe(true);
    for (const address of ["127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "192.0.2.1", "::1", "fc00::1", "fe80::1", "2001:db8::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1"]) {
      expect(isGloballyRoutableAddress(address), address).toBe(false);
    }
  });

  it("rejects IPv4 and bracketed IPv6 URL literals before any request", async () => {
    const base = { taskId: "22222222-2222-4222-8222-222222222222", attempt: 1, expectedTitle: "Role", expectedCompany: "Employer" };
    await expect(verifyPublicSource({ ...base, url: "https://127.0.0.1/job" })).rejects.toThrow(/public DNS hostname/);
    await expect(verifyPublicSource({ ...base, url: "https://[::1]/job" })).rejects.toThrow(/public DNS hostname/);
  });

  it("requires matching vacancy-shaped static HTML and rejects explicit soft-closed pages", () => {
    expect(inspectStaticVacancyHtml(vacancyHtml(), "Senior Project Manager", "Example Corp")).toMatchObject({ titleMatched: true, companyMatched: true, applySignal: true });
    expect(() => inspectStaticVacancyHtml(vacancyHtml("<p>This job is no longer available.</p>"), "Senior Project Manager", "Example Corp")).toThrow(/unavailable or closed/);
    expect(() => inspectStaticVacancyHtml(vacancyHtml(), "Different Role", "Example Corp")).toThrow(/identity and shape/);
    expect(() => inspectStaticVacancyHtml(vacancyHtml(), "Senior Project Manager", "ample")).toThrow(/identity and shape/);
    expect(() => inspectStaticVacancyHtml(vacancyHtml(), "Senior Project Manager", "---")).toThrow(/searchable text/);
    // Named entities decode to their letters, so save-time identity stays strict.
    const accented = vacancyHtml().replace("<p>Example Corp</p>", "<p>Jos&eacute; Silva Recruiting</p>");
    expect(inspectStaticVacancyHtml(accented, "Senior Project Manager", "José Silva Recruiting")).toMatchObject({ companyMatched: true });
    expect(() => inspectStaticVacancyHtml(accented, "Senior Project Manager", "Jos Silva Recruiting")).toThrow(/identity and shape/);
  });

  it("does not accept identity text found only in scripts or comments", () => {
    const unrelated = vacancyHtml()
      .replaceAll("Senior Project Manager", "Accountant")
      .replaceAll("Example Corp", "Other Employer")
      .replace("</body>", '<script>window.cachedJob = "Senior Project Manager at Example Corp"</script><!-- Senior Project Manager at Example Corp --></body>');
    expect(() => inspectStaticVacancyHtml(unrelated, "Senior Project Manager", "Example Corp")).toThrow(/identity and shape/);
  });

  it("calls a saved posting closed only on clear evidence", () => {
    const page = (status: number, html: string, redirected = false, contentType = "text/html") => ({ status, contentType, html, redirected });
    const title = "Senior Project Manager";
    expect(classifyPostingPage(page(200, vacancyHtml()), title)).toBe("open");
    expect(classifyPostingPage(page(404, ""), title)).toBe("closed");
    expect(classifyPostingPage(page(410, ""), title)).toBe("closed");
    // The role is shown and says it was filled, but the page still offers Apply: conflicting, so it stays.
    expect(classifyPostingPage(page(200, vacancyHtml("<p>This position has been filled.</p>")), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, "<h1>Open roles</h1><p>Product Designer</p>", true), title)).toBe("unknown");
    // Refusal pages behind a same-host redirect, and questions in page chrome, are not closures.
    expect(classifyPostingPage(page(200, "<html><head><title>Access denied</title></head><body><p>Access denied</p></body></html>", true), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, "<p>Just a moment… checking your browser.</p>", true), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, vacancyHtml("<footer>Posting closed? Browse other roles</footer>")), title)).toBe("open");
    // Conditional wording on a live page, empty app shells and consent pages are not closures either.
    expect(classifyPostingPage(page(200, "<p>Unrelated careers page text.</p><p>When the job is closed, candidates will receive an update.</p>" + "<p>Our teams and benefits. </p>".repeat(40)), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, vacancyHtml("<p>When the job is closed, candidates will receive an update.</p>")), title)).toBe("open");
    expect(classifyPostingPage(page(200, "<div id=root></div><script>boot()</script>", true), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, "<html><head><title>Cookie preferences</title></head><body>" + "<p>We use cookies to improve your experience. </p>".repeat(30) + "</body></html>", true), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, "<h1>Open roles</h1>" + "<p>Product Designer, Berlin. Data Analyst, Paris. </p>".repeat(20), true), title)).toBe("closed");
    expect(classifyPostingPage(page(200, `<h1>Careers</h1>${["4810021", "4810022", "4810023"].map((id) => `<a href="/jobs/${id}">Role ${id}</a>`).join("")}<p>${"Join a team that builds. ".repeat(30)}</p>`, true), title)).toBe("closed");
    // Closure wording about another vacancy, or asked as a question, does not hide a live role.
    expect(classifyPostingPage(page(200, vacancyHtml("<aside><h3>Similar roles</h3><p>Lead Designer: this position has been filled.</p></aside>")), title)).toBe("open");
    expect(classifyPostingPage(page(200, `<h1>${title}</h1><p>${"Lead a programme of work. ".repeat(30)}</p><aside><h3>Similar roles</h3><p>Lead Designer: this position has been filled.</p></aside>`), title)).toBe("open");
    expect(classifyPostingPage(page(200, vacancyHtml("<p>Is this posting closed or still accepting applications?</p>")), title)).toBe("open");
    // A long interstitial behind a same-host redirect is not a closure; an entity-encoded title still matches.
    expect(classifyPostingPage(page(200, `<html><head><title>Example Careers</title></head><body><h1>Verifying you are human</h1><div class="cf-turnstile"></div><p>${"Please wait while we check your connection. ".repeat(60)}</p></body></html>`, true), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, vacancyHtml().replace("<h1>Senior Project Manager</h1>", "<h1>Senior Project Manager &ndash; Payments</h1>"), true), "Senior Project Manager – Payments")).toBe("open");
    // A Turnstile widget inside an ordinary application form does not make a live posting a challenge page.
    expect(classifyPostingPage(page(200, vacancyHtml('<form><div class="cf-turnstile" data-sitekey="x"></div><button>Apply now</button></form>')), title)).toBe("open");
    // Refusal words inside a real job title do not hide it.
    expect(classifyPostingPage(page(200, vacancyHtml().replaceAll("Senior Project Manager", "Cookie Policy Manager")), "Cookie Policy Manager")).toBe("open");
    // A page that shows the role, says it is closed and offers no way to apply is closed.
    expect(classifyPostingPage(page(200, `<h1>${title}</h1><p>This job is no longer available.</p><p>${"Explore our other teams. ".repeat(30)}</p>`), title)).toBe("closed");
    // FAQ copy next to a live form, a language picker behind a redirect, and a sign-in page echoing the title are not closures or proof of life.
    expect(classifyPostingPage(page(200, vacancyHtml("<p>When a job posting is closed, candidates receive an update.</p><button>Submit application</button>").replace("<button>Apply now</button>", "")), title)).toBe("open");
    expect(classifyPostingPage(page(200, `<h1>Choose your country</h1>${"<p>Deutschland · France · España · Italia · Nederland · Polska · Sverige · United Kingdom</p>".repeat(12)}`, true), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, `<html><head><title>${title} | Sign in</title></head><body><h1>Sign in</h1><p>${title}</p><input type="password"></body></html>`), title)).toBe("unknown");
    // A closure heading still counts when a separate block asks a question.
    expect(classifyPostingPage(page(200, `<h1>This job is no longer available</h1><p>Looking for more opportunities?</p><p>${"Explore our teams and benefits. ".repeat(30)}</p>`, true), title)).toBe("closed");
    // A notice in a separate block under "Similar roles" (aside or not) is about another vacancy.
    const body = `<p>${"Lead a programme of work. ".repeat(30)}</p>`;
    expect(classifyPostingPage(page(200, `<h1>${title}</h1>${body}<aside><h3>Similar roles</h3><div>Lead Designer</div><p>This position has been filled.</p></aside>`), title)).toBe("open");
    expect(classifyPostingPage(page(200, `<h1>${title}</h1>${body}<section><h3>Related jobs</h3><div>Lead Designer</div><p>This position has been filled.</p></section>`), title)).toBe("open");
    expect(classifyPostingPage(page(200, `<h1>${title}</h1><p>This position has been filled.</p>${body}<h3>Similar roles</h3><div>Lead Designer</div>`), title)).toBe("closed");
    // Inline markup in a related-jobs heading still marks the section; a submit input counts in either attribute order.
    expect(classifyPostingPage(page(200, `<h1>${title}</h1>${body}<h3><span>Related</span> jobs</h3><div>Lead Designer</div><p>This position has been filled.</p>`), title)).toBe("open");
    const noticeOnly = `<h1>${title}</h1><p>This vacancy is closed.</p>${body}`;
    expect(classifyPostingPage(page(200, `${noticeOnly}<input value="Apply now" type="submit">`), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, `${noticeOnly}<input type="submit" value="Apply now">`), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, `${noticeOnly}<input type=submit value=Apply>`), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, `${noticeOnly}<input value=Apply type=submit>`), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, noticeOnly), title)).toBe("closed");
    // Country links are not vacancy links; vacancy links still make a redirected listing.
    const countries = ["germany", "france", "united-arab-emirates", "trinidad-and-tobago", "bosnia-and-herzegovina"].map((c) => `<a href="/careers/${c}">${c}</a>`).join("");
    expect(classifyPostingPage(page(200, `<h1>Careers</h1>${countries}<p>${"Find your next role with us. ".repeat(30)}</p>`, true), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, `<h1>Search jobs by country</h1>${countries}<p>${"Find your next role with us. ".repeat(30)}</p>`, true), title)).toBe("unknown");
    expect(classifyPostingPage(page(200, `<h1>Search jobs</h1><p>${"Find your next role with us. ".repeat(30)}</p>`, true), title)).toBe("unknown");
    // Word slugs, whether roles or team pages, are not vacancy evidence; numeric vacancy IDs are.
    for (const slugs of [["product-design-lead", "senior-data-analyst", "head-of-research"], ["engineering-and-technology", "product-and-design", "sales-and-marketing"]]) {
      expect(classifyPostingPage(page(200, `<h1>Careers</h1><h2>Explore our teams</h2>${slugs.map((r) => `<a href="/careers/${r}">${r}</a>`).join("")}<p>${"Find your next role with us. ".repeat(30)}</p>`, true), title)).toBe("unknown");
    }
    expect(classifyPostingPage(page(200, `<h1>Careers</h1>${["4810021", "4810022", "4810023"].map((id) => `<a href="/careers/jobs/${id}">Role</a>`).join("")}<p>${"Find your next role with us. ".repeat(30)}</p>`, true), title)).toBe("closed");
    // "You can no longer apply" is not a way to apply; an apply link is, however its href is spaced.
    const closedNotice = `<h1>${title}</h1><p>This vacancy is closed. You can no longer apply.</p><p>${"About the team. ".repeat(40)}</p>`;
    expect(classifyPostingPage(page(200, closedNotice), title)).toBe("closed");
    expect(classifyPostingPage(page(200, `${closedNotice}<a href = "/apply/123">Continue</a>`), title)).toBe("unknown");
    // "Search jobs" in site navigation does not make a country picker a careers listing.
    expect(classifyPostingPage(page(200, `<nav><a href="/jobs/search">Search jobs</a><a href="/jobs/a">A</a><a href="/jobs/b">B</a><a href="/jobs/c">C</a></nav><h1>Choose your country</h1>${"<p>Deutschland · France · España · Italia · Nederland · Polska</p>".repeat(15)}`, true), title)).toBe("unknown");
    // A sign-in page whose title tag is the role's title is still a sign-in page.
    expect(classifyPostingPage(page(200, `<html><head><title>${title}</title></head><body><h1>Sign in</h1><p>${title}</p></body></html>`), title)).toBe("unknown");
    // Accented titles written as named entities still match.
    expect(classifyPostingPage(page(200, vacancyHtml().replace("<h1>Senior Project Manager</h1>", "<h1>D&eacute;veloppeur logiciel</h1>"), true), "Développeur logiciel")).toBe("open");
    // Titles in any script are matched, and a different title is not.
    const hebrew = "מנהלת פרויקטים בכירה";
    expect(classifyPostingPage(page(200, `<h1>${hebrew}</h1><p>${"תיאור התפקיד ".repeat(60)}</p>`), hebrew)).toBe("open");
    expect(classifyPostingPage(page(200, `<h1>מעצבת מוצר</h1><p>${"משרות פתוחות בחברה ".repeat(40)}</p>${["48101", "48102", "48103"].map((id) => `<a href="/jobs/${id}">משרה</a>`).join("")}`, true), hebrew)).toBe("closed");
    // No redirect and no title: a script-rendered page or a bot wall, not proof it closed.
    expect(classifyPostingPage(page(200, "<div id=app></div>"), title)).toBe("unknown");
    for (const refused of [page(403, ""), page(429, ""), page(500, ""), page(200, "{}", false, "application/json")]) {
      expect(classifyPostingPage(refused, title)).toBe("unknown");
    }
  });

  it("treats a posting it cannot fetch safely as unknown, never closed", async () => {
    await expect(checkPostingStillOpen({ url: "https://127.0.0.1/job", expectedTitle: "Role" })).resolves.toBe("unknown");
    await expect(checkPostingStillOpen({ url: "http://employer.example/job", expectedTitle: "Role" })).resolves.toBe("unknown");
  });
});
