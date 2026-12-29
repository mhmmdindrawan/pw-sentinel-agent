// Event search across all gates. Filters live in the URL hash, so a
// filtered view can be shared and Back returns to it.

import { h, setText } from "../core/dom.js";
import { api } from "../core/api.js";
import { eventList } from "../ui/events.js";
import { backLink, fromPage } from "../ui/back.js";

export function mount(root, params, ctx) {
  const list = eventList({ showDevice: true, params, syncUrl: true, onAuthError: ctx.onAuthError });
  const ctrl = new AbortController();

  // Back goes to the gate the user came from (or the gate the filter names,
  // when opened from a shared link), else to Ringkasan when coming from it.
  const from = fromPage(ctx.from);
  let back = null;
  const gateId = from && from.deviceId ? from.deviceId : params.device_id;
  if (gateId) {
    const href = from && from.deviceId === gateId ? from.href : "#/device/" + encodeURIComponent(gateId);
    back = backLink(href, "Gate " + gateId);
    api("/v1/devices/" + encodeURIComponent(gateId), { signal: ctrl.signal })
      .then((d) => { if (d && d.device) setText(back, `← ${d.device.location} · ${d.device.gate}`); })
      .catch(() => { /* keep the device ID label */ });
  } else if (from && from.href === "#/") {
    back = backLink("#/", "Ringkasan");
  }

  root.replaceChildren(
    h("div", { class: "pagehead" }, h("div", {}, back, h("h1", { tabindex: "-1", text: "Event" }))),
    list.el);
  return { poller: { refresh: list.reload }, destroy: () => { ctrl.abort(); list.destroy(); } };
}
