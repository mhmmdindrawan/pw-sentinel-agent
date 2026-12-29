// backLink: the "← …" link above a page title. It points at the page the
// user came from inside the dashboard (with its filters), so Back on screen
// behaves like the browser's Back; opened from a shared link or after a
// reload it falls back to the page's parent.

import { h } from "../core/dom.js";

export function backLink(href, label) {
  return h("a", { href, class: "small back", text: "← " + label });
}

// fromPage turns the previous hash into { href, label, deviceId } or null.
export function fromPage(from) {
  if (!from || !from.startsWith("#/")) return null;
  const path = from.slice(1).split("?")[0];
  if (path === "/" || path === "") return { href: "#/", label: "Ringkasan" };
  if (path === "/events") return { href: from, label: "Event" };
  const m = path.match(/^\/device\/(.+)$/);
  if (m) return { href: from, label: "Detail gate", deviceId: decodeURIComponent(m[1]) };
  return null;
}
