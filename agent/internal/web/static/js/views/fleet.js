// Ringkasan: every gate grouped by location, red first, laid out as an
// issue stream (one row per gate with a 24-hour error graph). Applications
// (web, server, desktop, mobile — anything with kind != kiosk) get their own
// "Aplikasi" section after the locations. Built once;
// each refresh updates the existing nodes in place (keyed by device_id) so
// scroll position, keyboard focus and hover survive the 15-second poll.

import { dayPhrase, dailyReset } from "../core/period.js";
import { h, setText, debounce } from "../core/dom.js";
import { api } from "../core/api.js";
import { Poller } from "../core/poller.js";
import { connection } from "../core/connection.js";
import { nf, fmtClock, fmtBytes, fmtVersion, fmtSinceDuration, statusLabel, platformTransport, eventLabel, shortCode, incidentCodes, gateName, isApp, kindLabel } from "../core/format.js";
import { agoEl, setAgo, sinceEl, setSince } from "../core/ticker.js";
import { statusBadge, statusIcon, sevBadge } from "../ui/badges.js";
import { tile } from "../ui/tile.js";
import { spark } from "../ui/spark.js";

const INTERVAL = 15000;
const STATUS_TEXT_SINCE = { STALE: "Terlambat sejak", DOWN: "Mati sejak" };
// Filters survive navigating to a gate and back.
const filter = { location: "", q: "", color: "" };

export function mount(root, _params, ctx) {
  const updated = h("span", { class: "updated", text: "Memuat data…" });
  // The tiles double as status tabs: pressing one shows only those gates.
  const pick = (c) => () => { filter.color = filter.color === c ? "" : c; applyFilter(); };
  const tTotal = tile("Total", { onclick: () => { filter.color = ""; applyFilter(); }, sub: "tampilkan semua" });
  const tRed = tile("Bermasalah", { icon: statusIcon("red"), sub: "mati, belum lapor, atau error berat", onclick: pick("red") });
  const tYellow = tile("Perhatian", { icon: statusIcon("yellow"), sub: "terlambat, error sedang, atau antrean", onclick: pick("yellow") });
  const tGreen = tile("Normal", { icon: statusIcon("green"), sub: "melapor dengan baik", onclick: pick("green") });
  const unmapped = h("div", { class: "notice", hidden: true });
  // Where support is looking: site code/name and how this agent is reached.
  const siteLine = h("div", { class: "site-line muted small", hidden: true });
  const agentNotice = h("div", { class: "notice", hidden: true });
  // Open incidents: one line per gate in trouble, newest activity first.
  const incidentsBox = h("section", { class: "incidents", "aria-label": "Insiden aktif", hidden: true });

  const locSelect = h("select", { "aria-label": "Filter lokasi" }, h("option", { value: "", text: "Semua lokasi" }));
  locSelect.addEventListener("change", () => { filter.location = locSelect.value; applyFilter(); });
  const search = h("input", { type: "search", class: "search", placeholder: "Cari gate, device, atau event", "aria-label": "Cari gate", value: filter.q, autocomplete: "off" });
  search.addEventListener("input", debounce(() => { filter.q = search.value.trim().toLowerCase(); applyFilter(); }, 150));

  const sectionsEl = h("div", { class: "sections" }, skeletonCards());
  const empty = h("p", { class: "empty", hidden: true });

  root.replaceChildren(
    h("div", { class: "pagehead" }, h("div", {}, h("h1", { tabindex: "-1", text: "Ringkasan gate" }), siteLine), updated),
    h("div", { class: "tiles tabs-tiles", role: "group", "aria-label": "Saring menurut status" }, tTotal, tRed, tYellow, tGreen),
    agentNotice,
    incidentsBox,
    unmapped,
    h("div", { class: "controls" }, locSelect, search),
    sectionsEl, empty);

  const cards = new Map(); // device_id -> card element
  const sections = new Map(); // location -> {el, grid, meta}
  let devices = [];
  let hourly = {}, hourlyStart = "";
  let first = true;

  function apply(data) {
    devices = data.devices || [];
    hourly = data.hourly_24h || {};
    hourlyStart = data.hourly_start || "";
    if (first) {
      sectionsEl.replaceChildren();
      first = false;
    }
    const count = (c) => devices.filter((d) => d.color === c).length;
    const apps = devices.filter(isApp).length;
    tTotal.update(nf.format(devices.length),
      apps ? `${nf.format(devices.length - apps)} gate · ${nf.format(apps)} aplikasi` : "tampilkan semua gate");
    tRed.update(nf.format(count("red")));
    tYellow.update(nf.format(count("yellow")));
    tGreen.update(nf.format(count("green")));

    renderSite(data.site || {}, data.agent || {});
    renderIncidents(data.incidents || []);
    if (data.unmapped_24h) {
      unmapped.replaceChildren(
        `${nf.format(data.unmapped_24h)} event ${dayPhrase()} datang dari Cashless yang device_id-nya tidak cocok dengan tokennya (UNMAPPED). `,
        h("a", { href: "#/events?location=UNMAPPED", text: "Lihat event" }));
      unmapped.hidden = false;
    } else {
      unmapped.hidden = true;
    }

    const locations = [...new Set(devices.map((d) => d.location))].sort();
    syncOptions(locations);

    // Reconcile sections and cards: one per location for the gates, then
    // one for every application.
    const keys = [...new Set(devices.filter((d) => !isApp(d)).map((d) => d.location))].sort();
    if (devices.some(isApp)) keys.push(APPS);
    const seen = new Set();
    let prevSection = null;
    for (const loc of keys) {
      let sec = sections.get(loc);
      if (!sec) {
        const meta = h("span", { class: "muted small" });
        const grid = h("div", { class: "grid stream" });
        sec = { el: h("section", { class: "loc panel stream-panel" + (loc === APPS ? " apps" : ""), "aria-label": loc === APPS ? "Aplikasi" : "Lokasi " + loc },
          h("div", { class: "stream-head" },
            h("h2", {}, loc === APPS ? "Aplikasi" : loc, meta),
            h("span", { class: "col-spark", "aria-hidden": "true", text: "Error 24 jam" }),
            h("span", { class: "col-num", "aria-hidden": "true", text: "1 jam" }),
            h("span", { class: "col-num", "aria-hidden": "true", text: dailyReset() ? "Hari ini" : "24 jam" }),
            h("span", { class: "col-seen", "aria-hidden": "true", text: "Terakhir terlihat" })),
          grid), grid, meta };
        sections.set(loc, sec);
      }
      placeAfter(sectionsEl, sec.el, prevSection);
      prevSection = sec.el;

      const list = devices.filter((d) => inSection(d, loc));
      let prevCard = null;
      for (const d of list) {
        let card = cards.get(d.device_id);
        if (!card) {
          card = gateCard();
          cards.set(d.device_id, card);
        }
        card.update(d, hourly[d.device_id], hourlyStart);
        placeAfter(sec.grid, card, prevCard);
        prevCard = card;
        seen.add(d.device_id);
      }
    }
    for (const [id, card] of cards) {
      if (!seen.has(id)) { card.remove(); cards.delete(id); }
    }
    for (const [loc, sec] of sections) {
      if (!keys.includes(loc)) { sec.el.remove(); sections.delete(loc); }
    }
    renderUpdated();
    applyFilter();
  }

  // Open incidents read like an issue stream: what and where on the left,
  // the gate's 24-hour graph, event count and age in fixed columns.
  let incidentsKey = "";
  function renderIncidents(list) {
    const key = JSON.stringify([list.map((i) => [i.id, i.count, i.last_at]), list.map((i) => hourly[i.device_id])]);
    if (key === incidentsKey) return;
    incidentsKey = key;
    incidentsBox.hidden = !list.length;
    if (!list.length) { incidentsBox.replaceChildren(); return; }
    const byName = new Map(devices.map((d) => [d.device_id, gateName(d)]));
    const appIds = new Set(devices.filter(isApp).map((d) => d.device_id));
    const sorted = [...list].sort((a, b) => (a.last_at < b.last_at ? 1 : -1));
    incidentsBox.replaceChildren(
      h("div", { class: "stream-head" },
        h("h2", {}, "Insiden aktif ", h("span", { class: "muted small", text: nf.format(list.length) + " bermasalah" })),
        h("span", { class: "col-spark", "aria-hidden": "true", text: "Error 24 jam" }),
        h("span", { class: "col-num", "aria-hidden": "true", text: "Event" }),
        h("span", { class: "col-seen", "aria-hidden": "true", text: "Berlangsung" })),
      h("ul", { class: "incident-list" }, sorted.map((i) => {
        const sp = spark();
        sp.update(hourly[i.device_id], hourlyStart);
        return h("li", { class: "incident " + (i.severity === "HIGH" || i.severity === "CRITICAL" ? "red" : "yellow") },
          h("div", { class: "i-main" },
            h("a", { href: "#/device/" + encodeURIComponent(i.device_id) },
              h("b", { text: (appIds.has(i.device_id) ? "Aplikasi " : i.location + " ") + i.gate + (byName.get(i.device_id) ? " · " + byName.get(i.device_id) : "") })),
            h("div", { class: "codes", text: incidentCodes(i.codes) }),
            h("div", { class: "muted small", text: "Mulai " + fmtClock(new Date(i.started_at)) })),
          h("div", { class: "col-spark" }, sp),
          h("div", { class: "col-num" }, h("b", { text: nf.format(i.count) }), h("span", { class: "unit", text: " event" })),
          h("div", { class: "col-seen", text: fmtSinceDuration(i.started_at) }));
      })));
  }

  let siteKey = "";
  function renderSite(site, agent) {
    const key = JSON.stringify([site, agent.version, agent.tailscale_ip, agent.listen_addr, agent.db_size_bytes > agent.db_max_bytes * 0.8, agent.disk_free_bytes]);
    if (key === siteKey) return;
    siteKey = key;
    const parts = [];
    if (site.code) parts.push(h("b", { text: site.code + (site.name ? " · " + site.name : "") }));
    if (agent.tailscale_ip) parts.push("server " + agent.tailscale_ip + (agent.listen_addr ? ":" + agent.listen_addr.split(":").pop() : ""));
    else if (agent.listen_addr) parts.push("server " + agent.listen_addr);
    if (agent.version) parts.push(fmtVersion(agent.version));
    if (site.code && site.enroll_enabled) parts.push("pendaftaran Cashless aktif");
    siteLine.replaceChildren(...parts.flatMap((p, i) => (i ? [" · ", p] : [p])));
    siteLine.hidden = !parts.length;
    document.title = (site.code ? site.code + " — " : "") + "Parkways Sentinel";

    const warn = [];
    if (agent.db_max_bytes && agent.db_size_bytes > agent.db_max_bytes * 0.8) {
      warn.push(`Database Sentinel ${fmtBytes(agent.db_size_bytes)} dari batas ${fmtBytes(agent.db_max_bytes)}. Event tertua akan dibuang otomatis; periksa Cashless yang mengirim event berulang.`);
    }
    if (agent.disk_free_bytes && agent.disk_free_bytes < 1 << 30) {
      warn.push(`Sisa disk server Sentinel hanya ${fmtBytes(agent.disk_free_bytes)}.`);
    }
    agentNotice.replaceChildren(...warn.map((t) => h("div", { text: t })));
    agentNotice.hidden = !warn.length;
  }

  function syncOptions(locations) {
    const have = [...locSelect.options].slice(1).map((o) => o.value);
    if (have.join() === locations.join()) return;
    locSelect.replaceChildren(h("option", { value: "", text: "Semua lokasi" }),
      ...locations.map((l) => h("option", { value: l, text: l })));
    locSelect.value = locations.includes(filter.location) ? filter.location : "";
    // One server usually watches one location: a single choice is no choice.
    locSelect.hidden = locations.length < 2;
  }

  function applyFilter() {
    tTotal.setPressed(!filter.color);
    tRed.setPressed(filter.color === "red");
    tYellow.setPressed(filter.color === "yellow");
    tGreen.setPressed(filter.color === "green");
    let visibleTotal = 0;
    for (const [loc, sec] of sections) {
      const list = devices.filter((d) => inSection(d, loc));
      let visible = 0, bad = 0;
      for (const d of list) {
        const show = (!filter.location || d.location === filter.location) && (!filter.color || d.color === filter.color) && matches(d, filter.q);
        cards.get(d.device_id).hidden = !show;
        if (show) { visible++; if (d.color === "red") bad++; }
      }
      sec.el.hidden = visible === 0;
      setText(sec.meta, `${visible} ${loc === APPS ? "aplikasi" : "gate"}${bad ? " · " + bad + " bermasalah" : ""}`);
      visibleTotal += visible;
    }
    empty.hidden = first || visibleTotal > 0;
    setText(empty, devices.length ? (filter.color && !filter.q && !filter.location ? "Tidak ada gate dengan status ini." : "Tidak ada gate yang cocok dengan filter.") : "Belum ada gate terdaftar. Daftarkan dari aplikasi Cashless di setiap gate: Konfigurasi → Parkways Sentinel → Pengaturan Sentinel, isi Agent URL dan Kunci lokasi.");
  }

  function renderUpdated() {
    const st = connection.get();
    if (!st.lastOk) return;
    const stale = connection.isStale();
    setText(updated, stale
      ? `Data belum diperbarui sejak ${fmtClock(st.lastOk)}`
      : `Diperbarui ${fmtClock(st.lastOk)} · otomatis tiap 15 detik`);
    updated.classList.toggle("stale", stale);
  }
  const unsub = connection.subscribe(renderUpdated);

  const poller = new Poller((signal) => api("/v1/fleet", { signal }), {
    interval: INTERVAL, onData: apply, onAuthError: ctx.onAuthError,
  }).start();

  return { poller, destroy: () => { poller.stop(); unsub(); } };
}

// APPS keys the "Aplikasi" section; it cannot clash with a location code
// (those are upper-case letters and digits only).
const APPS = "~apps";
function inSection(d, key) {
  return key === APPS ? isApp(d) : !isApp(d) && d.location === key;
}

function matches(d, q) {
  if (!q) return true;
  return [d.device_id, d.gate, d.location, d.name, d.remote_addr, kindLabel(d.kind), d.last_error && d.last_error.event, d.last_error && d.last_error.error_code]
    .join(" ").toLowerCase().includes(q);
}

// placeAfter moves el right after prev (or to the front) only if it isn't
// already there — moving a node would drop keyboard focus inside it.
function placeAfter(parent, el, prev) {
  const want = prev ? prev.nextSibling : parent.firstChild;
  if (want === el) return;
  parent.insertBefore(el, want);
}

// gateCard is one stream row: gate, name and status with its identity and
// latest problem underneath, then the 24-hour graph, error counts and when
// it was last heard from. On phones the columns fold under the title.
function gateCard() {
  const gate = h("span", { class: "gate" });
  const kind = h("span", { class: "chip kind", hidden: true });
  const badge = statusBadge("green", "");
  const name = h("span", { class: "name", hidden: true });
  const ident = h("div", { class: "meta" });
  const since = sinceEl("", "since");
  const seen = agoEl("");
  const errs1 = h("b"), errs24 = h("b"), outbox = h("b");
  const outboxWrap = h("span", { class: "chip warn" }, "Antrean ", outbox);
  const lastSev = sevBadge("");
  const lastEvent = h("span", { class: "ev" });
  const lastCode = h("span", { class: "mono" });
  const lastAgo = agoEl("");
  const last = h("div", { class: "last" }, lastSev, lastEvent, h("span", { class: "muted small" }, lastCode, " · ", lastAgo));
  const hint = h("div", { class: "hint" });
  const sp = spark();

  const el = h("a", { class: "card" },
    h("div", { class: "c-main" },
      h("div", { class: "row" }, h("span", { class: "title" }, gate, kind, name), badge),
      h("div", { class: "meta-line" }, ident, outboxWrap),
      since, last, hint),
    h("div", { class: "col-spark" }, sp),
    h("div", { class: "col-num counts" },
      h("span", {}, h("span", { class: "unit" }, "Error 1 jam "), errs1)),
    h("div", { class: "col-num counts" },
      h("span", {}, h("span", { class: "unit" }, dailyReset() ? "Hari ini " : "24 jam "), errs24)),
    h("div", { class: "col-seen" }, h("span", { class: "unit" }, "Terakhir terlihat "), seen));

  el.update = (d, hours, startHour) => {
    el.setAttribute("href", "#/device/" + encodeURIComponent(d.device_id));
    el.className = "card " + d.color;
    const app = isApp(d);
    el.setAttribute("aria-label", `${app ? "Aplikasi" : d.location} ${d.gate}: ${statusLabel(d)}`);
    setText(gate, d.gate);
    setText(kind, kindLabel(d.kind));
    kind.hidden = !app;
    badge.update(d.color, statusLabel(d));
    // A name that only repeats the gate code ("1" / "1") says nothing new.
    const nm = gateName(d);
    setText(name, nm);
    name.hidden = !nm;
    setText(ident, [d.device_id, d.remote_addr, platformTransport(d), fmtVersion(d.app_version)].filter(Boolean).join(" · "));
    // "Mati sejak 10.58 · 12 mnt" only while the gate is not simply online.
    setSince(since, d.status === "ONLINE" ? "" : d.status_since, STATUS_TEXT_SINCE[d.status]);
    since.hidden = d.status === "ONLINE" || !d.status_since;
    setAgo(seen, d.last_seen);
    setText(errs1, nf.format(d.errors_1h || 0));
    setText(errs24, nf.format(d.errors_24h || 0));
    errs1.classList.toggle("zero", !d.errors_1h);
    errs24.classList.toggle("zero", !d.errors_24h);
    setText(outbox, nf.format(d.outbox_pending || 0));
    outboxWrap.hidden = !d.outbox_pending;
    const le = d.last_error;
    last.hidden = !le;
    if (le) {
      lastSev.update(le.severity);
      setText(lastEvent, eventLabel(le.event));
      setText(lastCode, shortCode(le.error_code));
      lastCode.title = le.error_code;
      setAgo(lastAgo, le.received_at);
    }
    hint.hidden = d.status !== "NEVER";
    setText(hint, app
      ? "Belum pernah melapor. Pastikan aplikasi ini memakai SDK Sentinel dengan Agent URL, Device ID, dan token (atau kunci lokasi) yang benar, dan server aplikasinya bisa menjangkau server Sentinel."
      : "Belum pernah melapor. Di aplikasi Cashless gate ini, buka Pengaturan Sentinel dan pastikan Agent URL dan Kunci lokasi sudah benar.");
    sp.update(hours, startHour);
  };
  return el;
}

function skeletonCards() {
  return h("div", { class: "panel stream-panel", "aria-hidden": "true" }, h("div", { class: "grid stream" },
    Array.from({ length: 4 }, () => h("div", { class: "card skeleton-card" },
      h("div", { class: "c-main" },
        h("span", { class: "skeleton-text", text: "G00 Gate Keluar" }),
        h("div", { class: "skeleton-text", text: "STI-G00-POS01 · 100.0.0.0 · v0.0.0" }))))));
}
