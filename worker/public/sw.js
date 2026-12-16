// TeamChat service worker: shows web push notifications (alerts get an Acknowledge button) and makes
// the web app installable. It doesn't cache anything: the app always loads fresh from the server.
"use strict";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {}); // a fetch handler is part of what makes the app installable

self.addEventListener("push", (event) => {
  let d = {};
  try {
    d = event.data ? event.data.json() : {};
  } catch {
    d = { title: "TeamChat", body: event.data ? event.data.text() : "" };
  }
  const urgent = d.severity === "critical" || d.severity === "warning";
  event.waitUntil(
    self.registration.showNotification(d.title || "TeamChat", {
      body: d.body || "",
      tag: d.tag || undefined,
      renotify: !!d.tag, // reminders reuse the alert's tag: replace it and buzz again
      requireInteraction: d.severity === "critical",
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: d.url || "/", ackToken: d.ackToken || null, title: d.title || "" },
      actions: urgent && d.ackToken ? [{ action: "ack", title: "Acknowledge" }] : [],
    }),
  );
});

async function focusOrOpen(url) {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const c of all) {
    if (new URL(c.url).origin === self.location.origin) {
      await c.focus();
      c.postMessage({ type: "open", url });
      return;
    }
  }
  await self.clients.openWindow(url);
}

self.addEventListener("notificationclick", (event) => {
  const data = event.notification.data || {};
  event.notification.close();
  if (event.action === "ack" && data.ackToken) {
    event.waitUntil(
      fetch("/api/push/ack", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ t: data.ackToken }),
      })
        .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
        .then(({ ok, j }) =>
          self.registration.showNotification(ok ? (j.alreadyAcked ? "Already acknowledged" : "Acknowledged") : "Couldn't acknowledge", {
            body: ok ? data.title : j.error || "Open TeamChat to acknowledge.",
            tag: "ack-result",
            icon: "/icon-192.png",
          }),
        )
        .catch(() => focusOrOpen(data.url || "/")),
    );
    return;
  }
  event.waitUntil(focusOrOpen(data.url || "/"));
});
