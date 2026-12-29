// Filterable, paginated event table shared by the Events page and the gate
// detail page.
//
// - Every filter change cancels the previous request; a late response for an
//   old filter can never overwrite a newer one (api.latest).
// - Lokasi and Gate are dropdowns of known gates; the code input is debounced; filters can be mirrored into the URL hash so
//   a view is shareable and Back restores it.
// - Rows expand through a real <button aria-expanded>, so keyboard works.
// - A failed load keeps the rows already shown and offers a retry.

import { h, setText, debounce } from "../core/dom.js";
import { api, latest, isAbort, AuthError } from "../core/api.js";
import { connection } from "../core/connection.js";
import { fmtTime, fmtShort, eventLabel, shortCode, gateName } from "../core/format.js";
import { agoEl } from "../core/ticker.js";
import { sevBadge } from "./badges.js";
import { ranges, defaultRange, rangeOf, sinceFor } from "../core/period.js";

const FILTER_KEYS = ["range", "severity", "location", "device_id", "error_code"];
const PAGE = 100;

export function eventList({ fixed = {}, showDevice = false, params = {}, syncUrl = false, onAuthError }) {
  const DEFAULTS = { range: defaultRange(), severity: "", location: "", device_id: "", error_code: "" };
  const f = Object.assign({}, DEFAULTS, pickFilters(params), fixed);
  f.range = rangeOf(f.range);
  let oldestId = 0;
  let newestAt = "";
  let rowCount = 0;

  const tbody = h("tbody");
  const cols = showDevice ? 7 : 6;
  const statusLine = h("div", { class: "list-status muted small", role: "status" });
  const retryBtn = h("button", { type: "button", class: "link", text: "Coba lagi", hidden: true, onclick: () => load(retryReset) });
  const moreBtn = h("button", { type: "button", class: "btn", text: "Muat lebih banyak", hidden: true, onclick: () => load(false) });
  const newer = h("div", { class: "newer", hidden: true },
    h("span", { text: "Ada event baru." }), " ",
    h("button", { type: "button", class: "link", text: "Tampilkan", onclick: () => load(true) }));
  let retryReset = true;

  const fetchPage = latest((signal, reset) => {
    const p = new URLSearchParams();
    for (const k of ["device_id", "location", "error_code", "severity"]) if (f[k]) p.set(k, f[k]);
    p.set("since", sinceFor(f.range));
    p.set("limit", String(PAGE));
    if (!reset && oldestId) p.set("before_id", oldestId);
    return api("/v1/events?" + p, { signal });
  });

  async function load(reset) {
    retryReset = reset;
    retryBtn.hidden = true;
    moreBtn.disabled = true;
    setText(moreBtn, "Memuat…");
    if (reset) {
      newer.hidden = true;
      tbody.classList.add("loading");
      if (!rowCount) tbody.replaceChildren(...skeletonRows(cols));
    }
    try {
      const evs = await fetchPage(reset);
      if (reset) {
        tbody.replaceChildren();
        rowCount = 0;
        newestAt = evs.length ? evs[0].received_at : "";
      }
      for (const e of evs) tbody.append(...eventRows(e, showDevice, cols));
      rowCount += evs.length;
      if (evs.length) oldestId = evs[evs.length - 1].id;
      moreBtn.hidden = evs.length < PAGE;
      setText(statusLine, rowCount ? "" : "Tidak ada event untuk filter ini.");
    } catch (err) {
      if (isAbort(err)) return;
      if (err instanceof AuthError) return onAuthError(err);
      connection.fail(err);
      if (reset && !rowCount) tbody.replaceChildren();
      setText(statusLine, "Gagal memuat event (" + err.message + ").");
      retryBtn.hidden = false;
    } finally {
      tbody.classList.remove("loading");
      moreBtn.disabled = false;
      setText(moreBtn, "Muat lebih banyak");
    }
  }

  const changed = () => {
    if (syncUrl) {
      const qs = new URLSearchParams();
      for (const k of FILTER_KEYS) if (f[k] && f[k] !== DEFAULTS[k] && !(k in fixed)) qs.set(k, f[k]);
      const s = qs.toString();
      history.replaceState(null, "", "#/events" + (s ? "?" + s : ""));
    }
    load(true);
  };
  const select = (key, label, options) => {
    const el = h("select", { "aria-label": label }, options.map(([v, t]) => h("option", { value: v, text: t, selected: v === f[key] })));
    el.addEventListener("change", () => { f[key] = el.value; changed(); });
    return el;
  };
  const text = (key, label, placeholder) => {
    const el = h("input", { type: "search", class: "search", placeholder, value: f[key], "aria-label": label, autocomplete: "off", spellcheck: "false" });
    el.addEventListener("input", debounce(() => {
      const v = el.value.trim();
      if (v !== f[key]) { f[key] = v; changed(); }
    }, 300));
    return el;
  };

  // Lokasi and Gate are picked from the gates this agent knows, so nobody
  // has to type a device_id exactly. A value from the URL that is not (or
  // not yet) in that list stays selected under its raw name.
  const locSel = "location" in fixed || "device_id" in fixed ? null : h("select", { "aria-label": "Lokasi" });
  const gateSel = "device_id" in fixed ? null : h("select", { "aria-label": "Gate" });
  let gates = [];
  const option = (v, t) => h("option", { value: v, text: t });
  function fillPickers() {
    if (locSel) {
      const locs = [...new Set(gates.map((g) => g.location))].sort();
      if (f.location && !locs.includes(f.location)) locs.push(f.location);
      locSel.replaceChildren(option("", "Semua lokasi"),
        ...locs.map((l) => option(l, l === "UNMAPPED" ? "UNMAPPED (device_id tidak cocok)" : l)));
      locSel.value = f.location;
      // One site per agent is the norm: a single choice is no choice.
      locSel.hidden = locs.length < 2 && !f.location;
    }
    if (gateSel) {
      const shown = gates.filter((g) => !f.location || g.location === f.location);
      const opts = shown.map((g) => option(g.device_id, gateLabel(g)));
      if (f.device_id && !shown.some((g) => g.device_id === f.device_id)) opts.push(option(f.device_id, f.device_id));
      gateSel.replaceChildren(option("", "Semua gate"), ...opts);
      gateSel.value = f.device_id;
    }
  }
  if (locSel) locSel.addEventListener("change", () => {
    f.location = locSel.value;
    // A gate from another location would leave the list empty.
    if (f.device_id && f.location && !gates.some((g) => g.device_id === f.device_id && g.location === f.location)) f.device_id = "";
    fillPickers();
    changed();
  });
  if (gateSel) gateSel.addEventListener("change", () => { f.device_id = gateSel.value; changed(); });
  const pickerCtrl = new AbortController();
  if (locSel || gateSel) {
    fillPickers();
    api("/v1/fleet", { signal: pickerCtrl.signal })
      .then((data) => { gates = (data && data.devices) || []; fillPickers(); })
      .catch(() => { /* keep "Semua …" plus any value from the URL */ });
  }

  // The pickers sit joined in one bar, like the page filters of an issue
  // tracker; the free-text code search follows on its own.
  const controls = h("div", { class: "controls" },
    h("div", { class: "pagefilters" },
      select("range", "Rentang waktu", ranges().map((r) => [r[0], r[1]])),
      locSel, gateSel,
      select("severity", "Severity minimum", [["", "Semua severity"], ["LOW", "LOW ke atas"], ["MEDIUM", "MEDIUM ke atas"], ["HIGH", "HIGH ke atas"], ["CRITICAL", "CRITICAL"]])),
    text("error_code", "Kode error", "Kode error (mis. PAY-002)"));

  const head = ["", "Waktu", showDevice ? "Gate" : null, "Masalah", "Kode", "Severity", "Pesan"].filter((x) => x !== null);
  const el = h("div", { class: "event-list" },
    controls, newer,
    h("div", { class: "panel table-wrap" },
      h("table", { class: "events" },
        h("thead", {}, h("tr", {}, head.map((t, i) => h("th", { text: t, scope: "col", "aria-label": i === 0 ? "Detail" : null })))),
        tbody),
      h("div", { class: "list-foot" }, statusLine, retryBtn, moreBtn)));

  load(true);
  return {
    el,
    reload: () => load(true),
    // noticeNewer shows the "new events" pill when the device has reported
    // something newer than the top row — without disturbing open rows.
    noticeNewer(lastEventAt) {
      if (lastEventAt && newestAt && lastEventAt > newestAt) newer.hidden = false;
    },
    destroy: () => { fetchPage.cancel(); pickerCtrl.abort(); },
  };
}

// gateLabel names a gate the way the dashboard shows it, with its
// device_id for whoever needs to match it against a kiosk config.
function gateLabel(g) {
  const nm = gateName(g);
  return `${g.location} · ${g.gate}${nm ? " " + nm : ""} (${g.device_id})`;
}

function pickFilters(params) {
  const out = {};
  for (const k of FILTER_KEYS) if (params[k]) out[k] = params[k];
  return out;
}

function skeletonRows(cols) {
  return Array.from({ length: 4 }, () => h("tr", { class: "skeleton-row", "aria-hidden": "true" },
    Array.from({ length: cols }, () => h("td", {}, h("span", { class: "skeleton-text", text: "xxxxxxxx" })))));
}

function eventRows(e, showDevice, cols) {
  const detailId = "ev-" + e.id;
  const detail = h("tr", { class: "detail", id: detailId, hidden: true },
    h("td", { colspan: cols }, detailPanel(e)));
  const toggle = h("button", { type: "button", class: "expand", "aria-expanded": "false", "aria-controls": detailId,
    "aria-label": "Detail event " + eventLabel(e.event) });
  toggle.append(h("span", { "aria-hidden": "true", text: "▸" }));
  const flip = () => {
    const open = detail.hidden;
    detail.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.classList.toggle("open", open);
  };
  toggle.addEventListener("click", (ev) => { ev.stopPropagation(); flip(); });

  const coalesced = e.context && e.context.coalesced_count;
  const when = e.occurred_at || e.received_at;
  // Cell classes double as grid areas for the phone card layout (app.css).
  const row = h("tr", { class: "clickable", "data-sev": e.severity || "" },
    h("td", { class: "c-toggle" }, toggle),
    h("td", { class: "c-time" }, h("span", { title: fmtTime(when), text: fmtShort(when) }), " ", agoEl(e.received_at, "muted small ago")),
    showDevice ? h("td", { class: "c-gate" }, h("a", { href: "#/device/" + encodeURIComponent(e.device_id), text: e.location + " " + e.gate })) : null,
    h("td", { class: "c-event" }, h("span", { class: "ev-name", text: eventLabel(e.event) }),
      coalesced ? h("span", { class: "muted small", text: " ×" + (coalesced + 1) }) : null,
      h("span", { class: "ev-sym muted small mono", text: e.event })),
    h("td", { class: "c-code mono", title: e.error_code, text: shortCode(e.error_code) }),
    h("td", { class: "c-sev" }, sevBadge(e.severity)),
    h("td", { class: "c-msg msg", text: e.message || "" }));
  // Mouse convenience: clicking the row toggles too, except on links/buttons.
  row.addEventListener("click", (ev) => {
    if (!ev.target.closest("a, button")) flip();
  });
  return [row, detail];
}

// Field labels for the detail panel, in display order. Anything else the
// agent returns (context, stack) gets its own block below the list.
const FIELDS = [
  ["message", "Pesan"], ["occurred_at", "Terjadi di Cashless", fmtTime], ["received_at", "Diterima server", fmtTime],
  ["device_id", "Device ID Cashless"], ["device", "Komponen"], ["app_version", "Versi aplikasi"],
  ["endpoint", "Endpoint"], ["http_status", "HTTP status"], ["duration_ms", "Durasi", (v) => v + " ms"],
  ["retry_count", "Percobaan ulang"], ["transaction_ref", "Ref. transaksi"], ["event_id", "Event ID"],
];

// detailPanel is what NOC reads when they open a row: labelled fields, the
// extra context the kiosk attached, and (for exceptions) the stack trace.
// "Salin untuk debugging" copies all of it as Markdown so it can be pasted
// into a chat, an issue, or an AI assistant unchanged.
function detailPanel(e) {
  const dl = h("dl", { class: "ev-fields" });
  for (const [k, label, fmt] of FIELDS) {
    if (k === "device" && !e[k]) { dl.append(h("div", {}, h("dt", { text: label }), h("dd", { text: "Aplikasi" }))); continue; }
    if (e[k] == null || e[k] === "") continue;
    dl.append(h("div", {}, h("dt", { text: label }), h("dd", { class: k === "message" ? "" : "mono", text: fmt ? fmt(e[k]) : String(e[k]) })));
  }
  const parts = [h("div", { class: "ev-head" },
    h("b", { text: eventLabel(e.event) }), " ", h("span", { class: "mono", text: e.error_code }), " ", h("span", { class: "muted small mono", text: e.event }),
    copyButton(e))];
  parts.push(dl);
  if (e.context && Object.keys(e.context).length) {
    parts.push(h("div", { class: "ev-block" }, h("div", { class: "ev-label", text: "Konteks" }),
      h("pre", { class: "ctx", text: JSON.stringify(e.context, null, 2) })));
  }
  if (e.stack) {
    parts.push(h("div", { class: "ev-block" }, h("div", { class: "ev-label", text: "Stack trace (baris kode yang gagal ada di paling bawah)" }),
      h("pre", { class: "ctx stack", text: e.stack })));
  }
  return h("div", { class: "ev-detail" }, ...parts);
}

function copyButton(e) {
  const btn = h("button", { type: "button", class: "link small copy", text: "Salin untuk debugging" });
  btn.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const text = debugMarkdown(e);
    let ok = false;
    // navigator.clipboard only exists on HTTPS/localhost; the dashboard is
    // usually opened over plain HTTP on a Tailscale IP, so fall back to the
    // selection-based copy, which still works there.
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); ok = true; } catch (_) { /* denied */ }
    }
    if (!ok) ok = copyBySelection(text);
    if (!ok) {
      // Last resort: one selectable box next to the button (reused on re-click).
      let ta = btn.nextElementSibling;
      if (!ta || !ta.classList.contains("copy-fallback")) {
        ta = h("textarea", { class: "copy-fallback", readonly: true, "aria-label": "Teks untuk disalin" });
        btn.after(ta);
      }
      ta.value = text;
      ta.focus();
      ta.select();
    }
    setText(btn, ok ? "Tersalin ✓" : "Salin manual dari kotak");
    setTimeout(() => setText(btn, "Salin untuk debugging"), 2500);
  });
  return btn;
}

function copyBySelection(text) {
  const ta = h("textarea", { readonly: true, "aria-hidden": "true" });
  ta.value = text;
  ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0";
  document.body.append(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
  ta.remove();
  return ok;
}

// debugMarkdown has everything a developer needs to start on a bug: which
// gate, which version, when, the message, the context, the stack — plus a
// link back to the gate's timeline around that moment.
export function debugMarkdown(e) {
  const when = e.occurred_at || e.received_at;
  const lines = [
    `## ${eventLabel(e.event)} — ${e.error_code} · ${e.event} (${e.severity})`,
    "",
    `- Gate: ${e.location} ${e.gate}${e.pos ? " " + e.pos : ""} (device_id \`${e.device_id}\`)`,
    `- Waktu: ${fmtTime(when)} (${when})`,
    e.app_version ? `- Versi aplikasi: ${e.app_version}` : null,
    e.message ? `- Pesan: ${e.message}` : null,
    e.endpoint ? `- Endpoint: ${e.endpoint}${e.http_status != null ? " → HTTP " + e.http_status : ""}${e.duration_ms != null ? " (" + e.duration_ms + " ms)" : ""}` : null,
    e.transaction_ref ? `- Ref. transaksi: ${e.transaction_ref}` : null,
    `- Event ID: ${e.event_id}`,
    `- Timeline gate: ${location.origin}${location.pathname}#/device/${encodeURIComponent(e.device_id)}`,
  ].filter((l) => l !== null);
  if (e.context && Object.keys(e.context).length) {
    lines.push("", "Konteks:", "```json", JSON.stringify(e.context, null, 2), "```");
  }
  if (e.stack) lines.push("", "Stack trace:", "```", e.stack.trimEnd(), "```");
  return lines.join("\n") + "\n";
}
