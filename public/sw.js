globalThis.addEventListener("install", () => {
  void globalThis.skipWaiting();
});

globalThis.addEventListener("activate", (event) => {
  event.waitUntil(globalThis.clients.claim());
});

// Keep private job-search data network-only. This handler enables app installation
// without persisting authenticated pages or API responses in the browser cache.
globalThis.addEventListener("fetch", (event) => {
  if (event.request.method === "GET") event.respondWith(fetch(event.request));
});

// Only pages of this app may be opened from a notification.
function appUrl(value) {
  const origin = globalThis.location.origin;
  try {
    const url = new URL(typeof value === "string" && value ? value : "/", origin);
    return url.origin === origin ? url.href : `${origin}/`;
  } catch {
    return `${origin}/`;
  }
}

globalThis.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = {};
  }
  const title = typeof message.title === "string" && message.title ? message.title : "Job Seeker";
  const options = { icon: "/icons/icon-192.png", data: { url: appUrl(message.url) } };
  if (typeof message.body === "string" && message.body) options.body = message.body;
  if (typeof message.tag === "string" && message.tag) options.tag = message.tag;
  event.waitUntil(globalThis.registration.showNotification(title, options));
});

globalThis.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = appUrl(event.notification.data?.url);
  event.waitUntil((async () => {
    const windows = await globalThis.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = windows.find((client) => new URL(client.url).origin === globalThis.location.origin);
    if (open) {
      try {
        const focused = await open.focus();
        await (focused ?? open).navigate(target);
        return;
      } catch {
        // An uncontrolled window cannot be navigated; open a new one instead.
      }
    }
    await globalThis.clients.openWindow(target);
  })());
});
