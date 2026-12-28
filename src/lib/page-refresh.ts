/**
 * Whether the device reports that it is offline. Offline, a refresh cannot fetch the page, and
 * Next.js then replaces the page with the browser's "no connection" page, which loses anything
 * typed and not yet saved (a reasons note, a form). A device that cannot tell (`onLine` missing)
 * counts as online.
 */
export function isOffline(device: { onLine?: boolean }): boolean {
  return device.onLine === false;
}

/** Whether a page may refresh itself now: only while it is shown and the device is online. */
export function mayRefresh(page: { visibilityState: string }, device: { onLine?: boolean }): boolean {
  return page.visibilityState === "visible" && !isOffline(device);
}
