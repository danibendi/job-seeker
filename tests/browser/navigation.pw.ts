import { expect, test, type Locator } from "@playwright/test";

const tabs = [
  ["requests", "Requests"],
  ["timeline", "Timeline"],
  ["tasks", "Tasks"],
  ["runs", "Searches"],
  ["requests", "Requests"],
  ["tasks", "Tasks"],
] as const;
const taskPage = "/activity?tab=tasks";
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
] as const;

test("signed-in Activity and menu navigation", async ({ page, hasTouch }) => {
  const password = process.env.JOB_SEEKER_LOGIN_PASSWORD;
  if (!password) throw new Error("Set JOB_SEEKER_LOGIN_PASSWORD to the generated test password.");

  const heading = (name: string | RegExp) => page.getByRole("heading", { level: 1, name, exact: true });
  const tab = (name: string) => page.getByRole("tab", { name, exact: true });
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

  async function selected(id: string, label: string) {
    await expect(page).toHaveURL(`/activity?tab=${id}`, clickDeadline);
    await expect(tab(label)).toHaveAttribute("aria-selected", "true", clickDeadline);
  }

  async function taskLink(label: string, taskTitle: string) {
    const link = page.getByRole("link", { name: label, exact: true });
    const target = new URL((await link.getAttribute("href", clickDeadline)) ?? "", page.url());
    expect(target.hash).toMatch(/^#task-[\da-f-]+$/);
    await click(label, link, async () => {
      await expect(page).toHaveURL(`${taskPage}${target.hash}`, clickDeadline);
      await expect(page.locator(target.hash).getByText(taskTitle, { exact: true })).toBeVisible(clickDeadline);
      // DEV-179: the card's first line (kind and status) must land on screen, below the sticky app bar
      // and above the phone tab bar.
      await expect.poll(() => page.locator(target.hash).evaluate((card) => {
        const bar = document.querySelector(".appbar");
        if (!bar) throw new Error("The sticky app bar is missing.");
        const tabbar = document.querySelector(".tabbar");
        const visibleBottom = tabbar && getComputedStyle(tabbar).display !== "none" ? tabbar.getBoundingClientRect().top : innerHeight;
        const top = card.getBoundingClientRect().top;
        const barBottom = bar.getBoundingClientRect().bottom;
        return top >= barBottom && top + 40 <= visibleBottom ? "on screen below the app bar"
          : `card top ${Math.round(top)} px, app bar bottom ${Math.round(barBottom)} px, visible bottom ${Math.round(visibleBottom)} px`;
      }), { timeout: 5_000 }).toBe("on screen below the app bar");
    });
  }

  await page.goto("/login");
  await page.getByLabel("Password", { exact: true }).fill(password);
  await click("Sign in", page.getByRole("button", { name: "Open Job Seeker" }), async () => {
    await expect(heading(/Alex Morgan/)).toBeVisible(clickDeadline);
  });

  for (let round = 1; round <= 5; round++) {
    await openActivity("tasks");
    // Exercise the fragment-only Next link as a first click on a fresh page as well.
    if (round % 2 === 0) await taskLink("Parent search", "Job search");
    for (const [id, label] of tabs) {
      await click(`Activity tab ${label} (round ${round}/5)`, tab(label), () => selected(id, label));
    }
  }
  await openActivity("tasks");
  await taskLink("Parent search", "Job search");
  await openActivity("tasks");
  await taskLink("Held task", "LinkedIn evaluation");

  await openActivity("timeline");
  const roleLink = page.locator(".timeline-text", { hasText: "Answered a fictional interview-prep question for Blue Oak Robotics" })
    .getByRole("link", { name: "Open", exact: true });
  const rolePath = await roleLink.getAttribute("href", clickDeadline);
  if (!rolePath?.startsWith("/jobs/")) throw new Error("Timeline Open does not link to a role.");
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
