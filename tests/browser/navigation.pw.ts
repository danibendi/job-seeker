import { expect, test, type Locator } from "@playwright/test";

// DEV-122 moved Tasks to Operator, so Activity has three views. Each round opens Searches and
// makes six switches, every one to a different view.
const tabs = [
  ["requests", "Requests"],
  ["timeline", "Timeline"],
  ["searches", "Searches"],
  ["requests", "Requests"],
  ["timeline", "Timeline"],
  ["searches", "Searches"],
] as const;
// Operator's views; Tasks is the page's plain address.
const operatorTabs = [
  ["/operator?tab=setup", "Setup"],
  ["/operator?tab=log", "Run log"],
  ["/operator", "Tasks"],
] as const;
const taskPage = "/operator";
const clickDeadline = { timeout: 8_000 };

const primaryMenu = [
  ["Home", "/", /Alex Morgan/],
  ["Pipeline", "/pipeline", "Pipeline"],
  ["Interviews", "/interviews", "Interviews"],
  ["CV", "/cv", "CV"],
] as const;
const moreMenu = [
  ["Activity", "/activity", "Agent activity"],
  ["Insights", "/insights", "Insights"],
  ["Agencies", "/agencies", "Agencies"],
  ["Watchlist", "/watchlist", "Watchlist"],
  ["Settings", "/settings", "Settings"],
  ["Operator", "/operator", "Operator"],
] as const;

test("signed-in Activity and menu navigation", async ({ page, hasTouch }) => {
  const password = process.env.JOB_SEEKER_LOGIN_PASSWORD;
  if (!password) throw new Error("Set JOB_SEEKER_LOGIN_PASSWORD to the generated test password.");

  const heading = (name: string | RegExp) => page.getByRole("heading", { level: 1, name, exact: true });
  // Activity and Operator switch views with links in a "View" navigation; the one shown is the current page.
  const tab = (name: string) => page.getByRole("navigation", { name: "View" }).getByRole("link", { name, exact: true });
  const menu = page.getByRole("navigation", { name: "Primary" });
  const press = (locator: Locator) => hasTouch ? locator.tap() : locator.click();

  // One deadline includes the interaction and all assertions about its result.
  async function click(name: string, control: Locator, landed: () => Promise<void>) {
    await test.step(name, async () => {
      await press(control);
      await landed();
    }, clickDeadline);
  }

  async function openActivity(id: string) {
    await page.goto(`/activity?tab=${id}`);
    // Match the DEV-140 reproducer. Let hydration and link prefetch settle on
    // each fresh document before the first interaction.
    await page.waitForLoadState("networkidle");
  }

  async function openTasks() {
    await page.goto(taskPage);
    await page.waitForLoadState("networkidle");
  }

  async function shown(path: string, label: string) {
    await expect(page).toHaveURL(path, clickDeadline);
    await expect(tab(label)).toHaveAttribute("aria-current", "page", clickDeadline);
  }

  const selected = (id: string, label: string) => shown(`/activity?tab=${id}`, label);

  // DEV-179: the card's first line (kind and status) must land on screen, below the sticky app bar
  // and above the phone tab bar.
  const expectCardInView = (hash: string) => expect.poll(() => page.locator(hash).evaluate((card) => {
    const bar = document.querySelector(".appbar");
    if (!bar) throw new Error("The sticky app bar is missing.");
    const tabbar = document.querySelector(".tabbar");
    const visibleBottom = tabbar && getComputedStyle(tabbar).display !== "none" ? tabbar.getBoundingClientRect().top : innerHeight;
    const top = card.getBoundingClientRect().top;
    const barBottom = bar.getBoundingClientRect().bottom;
    return top >= barBottom && top + 40 <= visibleBottom ? "on screen below the app bar"
      : `card top ${Math.round(top)} px, app bar bottom ${Math.round(barBottom)} px, visible bottom ${Math.round(visibleBottom)} px`;
  }), { timeout: 5_000 }).toBe("on screen below the app bar");

  // DEV-264: the card a link points to is the only one marked.
  const expectOnlyMarked = async (hash: string) => {
    await expect(page.locator(hash)).toHaveAttribute("aria-current", "true", clickDeadline);
    await expect(page.locator('[id^="task-"][aria-current]')).toHaveCount(1);
  };

  async function taskLink(label: string, taskTitle: string) {
    const link = page.getByRole("link", { name: label, exact: true });
    const target = new URL((await link.getAttribute("href", clickDeadline)) ?? "", page.url());
    expect(target.hash).toMatch(/^#task-[\da-f-]+$/);
    await click(label, link, async () => {
      await expect(page).toHaveURL(`${taskPage}${target.hash}`, clickDeadline);
      await expect(page.locator(target.hash).getByText(taskTitle, { exact: true })).toBeVisible(clickDeadline);
      await expectCardInView(target.hash);
      await expectOnlyMarked(target.hash);
    });
  }

  await page.goto("/login");
  // The login page has no sidebar: its card is centred in the whole window at every width,
  // not squeezed into the sidebar's column on a computer.
  await test.step("Login card centred", async () => {
    const card = await page.locator(".login-card").boundingBox();
    const width = page.viewportSize()?.width ?? 0;
    expect(card).not.toBeNull();
    expect(Math.abs(card!.x + card!.width / 2 - width / 2)).toBeLessThanOrEqual(1);
    expect(card!.width).toBeGreaterThanOrEqual(Math.min(380, width - 80));
  });
  await page.getByLabel("Password", { exact: true }).fill(password);
  await click("Sign in", page.getByRole("button", { name: "Open Job Seeker" }), async () => {
    await expect(heading(/Alex Morgan/)).toBeVisible(clickDeadline);
  });

  for (let round = 1; round <= 5; round++) {
    // Exercise the fragment-only Next link as a first click on a fresh page as well.
    if (round % 2 === 0) {
      await openTasks();
      await taskLink("Parent search", "Job search");
    }
    await openActivity("searches");
    for (const [id, label] of tabs) {
      await click(`Activity tab ${label} (round ${round}/5)`, tab(label), () => selected(id, label));
    }
  }
  await openTasks();
  await taskLink("Parent search", "Job search");
  await openTasks();
  await taskLink("Held task", "LinkedIn evaluation");
  // An address without a task leaves no card marked: Back, and the Tasks tab.
  const marked = page.locator('[id^="task-"][aria-current]');
  await test.step("Browser Back clears the mark", async () => {
    await page.goBack();
    await expect(page).toHaveURL(taskPage, clickDeadline);
    await expect(marked).toHaveCount(0);
  });
  await taskLink("Held task", "LinkedIn evaluation");
  await click("Operator tab Tasks clears the mark", tab("Tasks"), async () => {
    await expect(page).toHaveURL(taskPage, clickDeadline);
    await expect(marked).toHaveCount(0);
  });
  await openTasks();
  // DEV-191: a card further down the page must be in view when its address is opened directly, as in a new tab or
  // from an old Activity link, although the page streams in after the browser's own jump. That jump
  // finds the card on some loads by itself, so each address is opened several times.
  const parentHash = new URL((await page.getByRole("link", { name: "Parent search", exact: true }).getAttribute("href", clickDeadline)) ?? "", page.url()).hash;
  for (const address of [taskPage, "/activity?tab=tasks"]) {
    await test.step(`Open ${address}#task-… directly`, async () => {
      for (let load = 1; load <= 4; load++) {
        await page.goto("about:blank");
        await page.goto(`${address}${parentHash}`);
        await expect(page).toHaveURL(new RegExp(`/operator(\\?tab=tasks)?${parentHash}$`), clickDeadline);
        await expectCardInView(parentHash);
        await expectOnlyMarked(parentHash);
      }
    });
  }
  await openTasks();
  for (const [path, label] of operatorTabs) {
    await click(`Operator tab ${label}`, tab(label), () => shown(path, label));
  }

  await openActivity("timeline");
  const roleLink = page.locator(".timeline-text", { hasText: "Answered a fictional interview-prep question for Blue Oak Robotics" })
    .getByRole("link", { name: "Design Operations Manager · Blue Oak Robotics", exact: true });
  const rolePath = await roleLink.getAttribute("href", clickDeadline);
  if (!rolePath?.startsWith("/jobs/")) throw new Error("Timeline role link does not link to a role.");
  await click("Open role from Timeline", roleLink, async () => {
    await expect(page).toHaveURL(rolePath, clickDeadline);
    await expect(heading("Design Operations Manager")).toBeVisible(clickDeadline);
  });
  await test.step("Browser Back to Timeline", async () => {
    await page.goBack();
    await selected("timeline", "Timeline");
  }, clickDeadline);

  for (const [label, path, title] of primaryMenu) {
    await click(`Menu → ${label}`, menu.getByRole("link", { name: label, exact: true }), async () => {
      await expect(page).toHaveURL(path, clickDeadline);
      await expect(heading(title)).toBeVisible(clickDeadline);
    });
  }
  for (const [label, path, title] of moreMenu) {
    if (hasTouch) {
      await click("Menu → More", menu.getByRole("link", { name: "More", exact: true }), async () => {
        await expect(page).toHaveURL("/more", clickDeadline);
        await expect(heading("More")).toBeVisible(clickDeadline);
      });
    }
    const link = hasTouch ? page.locator(".menu-list").getByRole("link").filter({ hasText: title })
      : menu.getByRole("link", { name: label, exact: true });
    await click(`Menu → ${label}`, link, async () => {
      await expect(page).toHaveURL(path, clickDeadline);
      await expect(page.locator(".appbar-title")).toHaveText(title, clickDeadline);
    });
  }

  // DEV-220: the phone's proposed-changes button must not be on show before it works. Hold the
  // page's scripts back, as a slow connection does, then let them through and tap once.
  if (hasTouch) await test.step("Proposed changes opens with one tap on a slow page", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const scripts = "**/_next/static/**/*.js";
    await page.route(scripts, async (route) => { await held; await route.continue(); });
    try {
      await page.goto("/cv?tailoring=00000006-0000-4000-8000-000000000001", { waitUntil: "commit" });
      await expect(heading("CV for Northstar Loom Labs")).toBeVisible(clickDeadline);
      const review = page.getByRole("button", { name: "Review 3 proposed changes", exact: true });
      await expect(page.locator(".only-mobile .skeleton")).toBeVisible(clickDeadline);
      await expect(review).toHaveCount(0);
      release();
      await review.tap(clickDeadline);
      const sheet = page.getByRole("dialog", { name: "Changes for Northstar Loom Labs" });
      await expect(sheet).toBeVisible(clickDeadline);
      // DEV-262: the sheet still closes with one tap after reading to its end.
      expect(await sheet.evaluate((box) => { box.scrollTo(0, box.scrollHeight); return box.scrollTop; })).toBeGreaterThan(100);
      const close = sheet.getByRole("button", { name: "Close", exact: true });
      await expect(close).toBeInViewport({ ratio: 1 });
      await close.tap(clickDeadline);
      await expect(sheet).toHaveCount(0);
    } finally {
      release();
      await page.unroute(scripts);
    }
  });

  // A finished search shows what it found, as its request does.
  await openActivity("searches");
  const found = page.getByText("Reviewed 12 fictional sources and surfaced 4 demo roles.");
  await expect(found).toBeHidden();
  await click("Answer on a finished search", page.locator(".srow").filter({ has: found }).getByText("Answer", { exact: true }), () => expect(found).toBeVisible(clickDeadline));

  // One that did not finish says why, as its request does.
  await expect(page.locator(".srow", { hasText: "Didn’t finish" }).getByText("Synthetic search failure for the browser check.")).toBeVisible();

  // DEV-192: a refused Search now gives its reason in the page, not inside the sticky app bar.
  await page.goto("/operator?tab=setup");
  await page.waitForLoadState("networkidle");
  for (const source of await page.getByRole("group", { name: "Sources" }).getByRole("checkbox").all()) await source.uncheck();
  await click("Save Setup without sources", page.getByRole("button", { name: "Save", exact: true }), async () => {
    await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible(clickDeadline);
  });
  await openActivity("timeline");
  const barHeight = () => page.locator(".appbar").evaluate((bar) => bar.getBoundingClientRect().height);
  const normalHeight = await barHeight();
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await click("Search now without sources → reason below the app bar", page.getByRole("button", { name: "Search now", exact: true }), async () => {
    const reason = page.locator("p.error[role=alert]");
    await expect(reason).toHaveText("Enable at least one search source in Operator → Setup first", clickDeadline);
    await expect(page.locator(".appbar [role=alert]")).toHaveCount(0);
    expect(await barHeight()).toBe(normalHeight);
    await expect(page.locator(".appbar-title")).toBeInViewport({ ratio: 1 });
    // It is scrolled into view, clear of the sticky bar, even when the page was scrolled down.
    await expect.poll(async () => ((await reason.boundingBox())?.y ?? 0) - normalHeight, clickDeadline).toBeGreaterThanOrEqual(0);
  });

  await click("Operator → Setup in the reason", page.getByRole("alert").getByRole("link", { name: "Operator → Setup", exact: true }), async () => {
    await expect(page).toHaveURL("/operator?tab=setup", clickDeadline);
    await expect(page.getByRole("group", { name: "Sources" })).toBeVisible(clickDeadline);
  });

  // Activity is the one place with Search now.
  await page.goto("/settings?tab=schedule");
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("heading", { name: "Search schedule", exact: true })).toBeVisible(clickDeadline);
  await expect(page.getByRole("button", { name: "Search now", exact: true })).toHaveCount(0);

  // DEV-263 and DEV-264: from the refusal, switch a source on, go back, search, see what it waits for, and cancel it.
  await openActivity("searches");
  await click("Search now → reason", page.getByRole("button", { name: "Search now", exact: true }), async () => {
    await expect(page.getByRole("alert").getByRole("link", { name: "Operator → Setup", exact: true })).toBeVisible(clickDeadline);
  });
  await click("Operator → Setup in the reason, again", page.getByRole("alert").getByRole("link", { name: "Operator → Setup", exact: true }), async () => {
    await expect(page.getByRole("group", { name: "Sources" })).toBeVisible(clickDeadline);
  });
  // A look at Tasks on the way must not make Back stop there.
  await click("Operator tab Tasks", tab("Tasks"), () => shown(taskPage, "Tasks"));
  await click("Operator tab Setup", tab("Setup"), () => shown("/operator?tab=setup", "Setup"));
  await page.getByRole("group", { name: "Sources" }).getByRole("checkbox", { name: /public web search/ }).check();
  await click("Save Setup with a source", page.getByRole("button", { name: "Save", exact: true }), async () => {
    await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible(clickDeadline);
  });
  await click("Back arrow → Activity", page.getByRole("button", { name: "Back", exact: true }), () => selected("searches", "Searches"));
  await click("Search now → waiting, with what for", page.getByRole("button", { name: "Search now", exact: true }), async () => {
    await expect(page.locator(".srow").first()).toContainText("Waiting · no assistant connected", clickDeadline);
  });
  await openActivity("requests");
  const waitingRequest = page.locator(".row", { hasText: "Draft a concise follow-up for Harbor & Finch" });
  await click("Waiting request → its task", waitingRequest.getByRole("link", { name: "Draft a concise follow-up for Harbor & Finch", exact: true }), () => expect(page.locator("article[aria-current]").getByText("Waiting for user")).toBeInViewport(clickDeadline));
  await openActivity("requests");
  await click("Role on a waiting request", waitingRequest.getByRole("link", { name: "Service Design Lead", exact: true }), async () => {
    await expect(page).toHaveURL(/\/jobs\//, clickDeadline);
  });
  await openActivity("searches");
  // The waiting search opens its task, where it can be cancelled.
  const queuedSearch = page.locator("article[aria-current]", { hasText: "Job search" }).filter({ hasText: "Queued" });
  await click("Waiting search → its task", page.locator(".srow").first(), () => expect(queuedSearch).toBeInViewport(clickDeadline));
  // It sits right under the header, so no part of the card above it, such as its Resume worker, is in view without the rest.
  await expect.poll(async () => ((await queuedSearch.boundingBox())?.y ?? 0) - ((await page.locator(".appbar").boundingBox())?.height ?? 0), clickDeadline).toBeLessThan(20);
  await click("Cancel the search", queuedSearch.getByRole("button", { name: "Cancel", exact: true }), async () => {
    await expect(page.locator("article", { hasText: "Job search" }).filter({ hasText: "Queued" })).toHaveCount(0, clickDeadline);
  });
  // It stays a link afterwards, to see how it ended.
  await openActivity("searches");
  await click("Cancelled search → its task", page.locator(".srow").first(), () => expect(page.locator("article[aria-current]", { hasText: "Job search" }).getByText("Cancelled by you")).toBeInViewport(clickDeadline));
  await openActivity("timeline");
  await expect(page.locator(".timeline-text", { hasText: "Cancelled a job search." })).toHaveCount(hasTouch ? 2 : 1, clickDeadline);
  await openActivity("requests");
  const cancelledRow = page.locator(".row", { hasText: "Run a job search now" }).first();
  await expect(cancelledRow.getByText(/· Cancelled by you · Search/)).toBeVisible(clickDeadline);
  await expect(cancelledRow.locator(".error")).toHaveCount(0);
  await page.goto("/");
  await expect(heading(/Alex Morgan/)).toBeVisible(clickDeadline);
  await expect(page.getByText("Run a job search now", { exact: true })).toHaveCount(0);

  // Retry queues work. Keep it after the navigation checks so the Activity
  // refresh that can follow a queued task cannot rescue a stalled click.
  await openActivity("requests");
  const requestText = hasTouch ? "Review the fictional phone CV" : "Compare the two CV variants for Cedar Kite";
  const request = page.locator(".row", { hasText: requestText });
  const retry = request.getByRole("button", { name: "Retry", exact: true });
  await expect(request.getByText(/· Failed/)).toBeVisible(clickDeadline);
  await click("Retry failed request → Waiting", retry, async () => {
    await expect(request.getByText(/· Waiting/)).toBeVisible(clickDeadline);
    await expect(retry).toHaveCount(0, clickDeadline);
  });
});
