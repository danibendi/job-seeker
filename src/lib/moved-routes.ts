/**
 * Activity tabs that moved to the operator's page (DEV-122). Old links,
 * including `#task-…` anchors in notifications, land on the new place: a real
 * HTTP redirect keeps the fragment, which a redirect during page streaming loses.
 */
const MOVED_ACTIVITY_TABS: Record<string, { pathname: string; tab?: string }> = {
  tasks: { pathname: "/operator" },
  runs: { pathname: "/operator", tab: "log" },
};

export function movedRoute(url: URL): URL | null {
  if (url.pathname !== "/activity") return null;
  const tab = url.searchParams.get("tab") ?? "";
  if (!Object.hasOwn(MOVED_ACTIVITY_TABS, tab)) return null;
  const moved = MOVED_ACTIVITY_TABS[tab];
  const target = new URL(moved.pathname, url);
  if (moved.tab) target.searchParams.set("tab", moved.tab);
  return target;
}
