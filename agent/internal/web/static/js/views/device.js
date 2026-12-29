// Gate detail, laid out like an issue page: title and headline numbers on
// top, the story (chart, incidents, codes, history, timeline) in the main
// column and the gate's facts plus its top error codes in a side column. Refreshes every 30s in place; the timeline is not
// reloaded under the user's feet — a "new events" notice appears instead.

import { dayWord, dayPhrase, dailyReset, sinceReset } from "../core/period.js";
import { h, setText } from "../core/dom.js";
import { api, ApiError } from "../core/api.js";
import { Poller } from "../core/poller.js";
import { nf, fmtTime, fmtDuration, fmtSinceDuration, STATUS_TEXT, statusLabel, platformLabel, transportLabel, eventLabel, shortCode, incidentCodes, gateName, isApp, kindLabel } from "../core/format.js";
import { agoEl, setAgo, sinceEl, setSince } from "../core/ticker.js";
import { statusBadge, sevBadge } from "../ui/badges.js";
import { tile } from "../ui/tile.js";
import { hourlyChart } from "../ui/chart.js";
import { eventList } from "../ui/events.js";
import { backLink, fromPage } from "../ui/back.js";

const INTERVAL = 30000;

export function mount(root, params, ctx) {
  const id = params.id;
  const title = h("h1", { tabindex: "-1" }, h("span", { class: "skeleton-text", text: "STI · G00" }));
  const badge = statusBadge("green", "");
  badge.hidden = true;
  const sub = h("div", { class: "muted small mono", text: id });

  const tErr1 = tile("Error 1 jam");
  const topCodes = h("div", { class: "dist" }, h("p", { class: "muted small", text: "Memuat…" }));
  const tErr24 = tile("Error " + dayWord());
  const tOutbox = tile("Antrean di Cashless", { sub: "event belum terkirim" });
  const tUptime = tile("Uptime aplikasi");

  const info = {};
  const rows = {};
  const infoItem = (key, label) => {
    info[key] = h("dd", { class: "skeleton-text", text: "—————" });
    return (rows[key] = h("div", {}, h("dt", { text: label }), info[key]));
  };
  const seenAgo = agoEl("");
  const seenAbs = h("span");
  const statusSince = sinceEl("", "muted small");

  const chart = hourlyChart();
  const summaryBox = h("div", { class: "panel table-wrap" }, h("p", { class: "muted", text: "Memuat…" }));
  const historyBox = h("div", { class: "panel table-wrap" }, h("p", { class: "muted", text: "Memuat…" }));
  // Five columns scroll sideways on a phone, so the wrapper is keyboard-reachable.
  const incidentBox = h("div", { class: "panel table-wrap", tabindex: "0", role: "region", "aria-label": "Tabel insiden" }, h("p", { class: "muted", text: "Memuat…" }));
  // Shown when one event name dominates the day: that is log noise for
  // the developer to turn into a structured event, not a gate fault.
  const noisy = h("div", { class: "notice", hidden: true });
  const events = eventList({ fixed: { device_id: id }, onAuthError: ctx.onAuthError });

  let side, factsBox;
  const box = (title, ...content) => h("section", { class: "box" }, h("div", { class: "box-head" }, h("h2", { text: title })), ...content);
  const facts = h("dl", { class: "dl" },
      h("div", {}, h("dt", { text: "Status" }), h("dd", {}, (info.status = h("span", { class: "skeleton-text", text: "—————" })), " ", statusSince)),
      h("div", {}, h("dt", { text: "Terakhir terlihat" }), h("dd", {}, seenAgo, " ", seenAbs)),
      infoItem("hb", "Heartbeat terakhir"),
      infoItem("ev", "Event terakhir"),
      infoItem("kind", "Jenis"),
      infoItem("platform", "Platform"),
      infoItem("transport", "Koneksi hardware"),
      infoItem("app", "Versi aplikasi"),
      infoItem("sdk", "Versi SDK"),
      infoItem("addr", "Alamat"),
      infoItem("pos", "POS"));
  const body = h("div", { class: "issue-layout" },
    h("div", { class: "issue-main" },
      box(dailyReset() ? `Error per jam (hari ini, sejak ${dailyReset().replace(":", ".")})` : "Error per jam (24 jam terakhir)", h("div", { class: "box-body" }, chart)),
      box("Insiden", incidentBox),
      noisy,
      box(`Ringkasan kode error (${dayWord()})`, summaryBox),
      box("Riwayat status", historyBox),
      h("section", { class: "timeline" }, h("h2", { text: "Timeline event" }), events.el)),
    (side = h("aside", { class: "issue-side", "aria-label": "Detail gate" },
      (factsBox = box("Detail gate", h("div", { class: "box-body" }, facts))),
      box(`Kode error teratas (${dayWord()})`, h("div", { class: "box-body" }, topCodes)))));

  // From the event list, go back to it (with its filters); else Ringkasan.
  const from = fromPage(ctx.from);
  const back = from && from.label === "Event" ? backLink(from.href, "Event") : backLink("#/", "Ringkasan");
  root.replaceChildren(
    h("div", { class: "pagehead issue-head" },
      h("div", { class: "issue-title" }, back, h("div", { class: "title-row" }, title, badge), sub),
      h("div", { class: "tiles head-stats" }, tErr1, tErr24, tOutbox, tUptime)),
    body);

  let summaryKey = "", historyKey = "", incidentKey = "";
  function apply(data) {
    if (data.notFound) {
      poller.stop();
      title.replaceChildren("Gate tidak ditemukan");
      body.replaceChildren(h("div", { class: "panel" },
        h("p", { text: `Tidak ada gate dengan Device ID ${id} di server Sentinel ini. Mungkin gate sudah dicabut, atau alamatnya salah ketik.` }),
        h("a", { href: "#/", text: "Kembali ke ringkasan" })));
      return;
    }
    const d = data.device;
    const nm = gateName(d);
    // An application (web/server/desktop/mobile) is not a gate: say so.
    const app = isApp(d);
    const head = app ? `${kindLabel(d.kind) || "Aplikasi"} · ${d.gate}` : `${d.location} · ${d.gate}`;
    document.title = `${head.replace(" · ", " ")}${nm ? " " + nm : ""} — Parkways Sentinel`;
    title.replaceChildren(head, nm ? h("span", { class: "title-name", text: nm }) : "");
    const what = app ? "Detail aplikasi" : "Detail gate";
    side.setAttribute("aria-label", what);
    setText(factsBox.querySelector("h2"), what);
    tOutbox.setLabel(app ? "Antrean di aplikasi" : "Antrean di Cashless");
    setText(sub, "Device ID " + d.device_id);
    badge.hidden = false;
    badge.update(d.color, statusLabel(d));
    tErr1.update(nf.format(d.errors_1h || 0));
    tErr24.update(nf.format(d.errors_24h || 0));
    tOutbox.update(nf.format(d.outbox_pending || 0), d.outbox_dropped ? nf.format(d.outbox_dropped) + " event terpaksa dibuang aplikasi" : "event belum terkirim");
    // Uptime comes with heartbeats; without them the tile would only say "—".
    tUptime.hidden = !d.uptime_s;
    tUptime.update(fmtDuration(d.uptime_s));

    const set = (k, v) => { info[k].classList.remove("skeleton-text"); setText(info[k], v); };
    set("status", STATUS_TEXT[d.status] || d.status);
    setSince(statusSince, d.status_since, "sejak");
    setAgo(seenAgo, d.last_seen);
    setText(seenAbs, d.last_seen ? "(" + fmtTime(d.last_seen) + ")" : "");
    set("hb", fmtTime(d.last_heartbeat_at));
    set("ev", fmtTime(d.last_event_at));
    // Rows this gate never fills (hardware link on a non-Tongbao gate, SDK
    // version without heartbeats…) are left out instead of showing "—".
    const opt = (k, v) => { set(k, v || ""); rows[k].hidden = !v; };
    opt("hb", d.last_heartbeat_at ? fmtTime(d.last_heartbeat_at) : "");
    opt("kind", app ? kindLabel(d.kind) : "");
    opt("platform", platformLabel(d.platform));
    opt("transport", transportLabel(d.transport));
    opt("app", d.app_version);
    opt("sdk", d.sdk_version);
    opt("addr", d.remote_addr);
    opt("pos", d.pos);

    chart.update(sinceReset(data.hourly_24h || []));
    const k = JSON.stringify(data.summary_24h || []);
    if (k !== summaryKey) {
      summaryKey = k;
      summaryBox.replaceChildren(summaryTable(data.summary_24h || [], d.device_id));
      topCodes.replaceChildren(distribution(data.summary_24h || [], d.device_id));
      renderNoisy(data.summary_24h || []);
    }
    const ik = JSON.stringify((data.incidents || []).map((i) => [i.id, i.count, i.last_at, i.resolved_at]));
    if (ik !== incidentKey) {
      incidentKey = ik;
      incidentBox.replaceChildren(incidentTable(data.incidents || []));
    }
    const hk = JSON.stringify(data.status_history || []);
    if (hk !== historyKey) {
      historyKey = hk;
      historyBox.replaceChildren(historyTable(data.status_history || []));
    }
    events.noticeNewer(d.last_event_at);
  }

  function renderNoisy(rows) {
    const top = [...rows].sort((a, b) => b.count - a.count)[0];
    const total = rows.reduce((n, r) => n + r.count, 0);
    const show = top && top.count >= 100 && top.count / total >= 0.5;
    noisy.hidden = !show;
    if (!show) return;
    noisy.replaceChildren(
      h("b", { text: "Event paling berisik: " }),
      `${eventLabel(top.event)} (${top.event}) ${nf.format(top.count)}× ${dayPhrase()} — ${Math.round(100 * top.count / total)} % dari semua event gate ini. `,
      top.event.startsWith("LOG_")
        ? "Ini catatan log mentah dari aplikasi Cashless, belum tentu gangguan. Minta developer aplikasi Cashless mengirimnya sebagai satu laporan saat masalah muncul dan satu saat pulih, supaya timeline mudah dibaca."
        : "Cashless melaporkan hal yang sama berulang kali. Cek di gate apakah masalahnya memang terus terjadi.");
  }

  const poller = new Poller(async (signal) => {
    try {
      return await api("/v1/devices/" + encodeURIComponent(id), { signal });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return { notFound: true };
      throw err;
    }
  }, { interval: INTERVAL, onData: apply, onAuthError: ctx.onAuthError }).start();

  return { poller, destroy: () => { poller.stop(); events.destroy(); } };
}

// distribution shows the top error codes as shares of the day's events,
// like the tag breakdown beside an issue: label, count, and a bar.
function distribution(rows, deviceId) {
  if (!rows.length) return h("p", { class: "muted small", text: `Tidak ada error ${dayPhrase()}.` });
  const total = rows.reduce((n, r) => n + r.count, 0);
  const top = [...rows].sort((a, b) => b.count - a.count).slice(0, 5);
  const rest = total - top.reduce((n, r) => n + r.count, 0);
  const item = (label, count, href, sev) => {
    const pct = Math.round((100 * count) / total);
    return h("li", {},
      h("div", { class: "dist-row" },
        href ? h("a", { class: "dist-link", href, text: label }) : h("span", { text: label }),
        h("span", { class: "dist-n", text: `${nf.format(count)} · ${pct} %` })),
      h("div", { class: "dist-bar", "aria-hidden": "true" }, h("span", { class: "sev-fill " + (sev || ""), style: `width:${Math.max(2, pct)}%` })));
  };
  return h("ul", { class: "dist-list" },
    top.map((r) => item(eventLabel(r.event), r.count,
      "#/events?device_id=" + encodeURIComponent(deviceId) + "&error_code=" + encodeURIComponent(r.error_code), r.severity)),
    rest > 0 ? item("Lainnya", rest, null, "") : null);
}

// incidentTable lists a gate's incidents newest first: when, how long,
// how many events and which kinds.
function incidentTable(rows) {
  if (!rows.length) return h("p", { class: "muted", text: "Belum ada insiden tercatat." });
  return h("table", {},
    h("thead", {}, h("tr", {}, ["Status", "Mulai", "Lama", "Event", "Isi"].map((t, i) => h("th", { scope: "col", class: i === 3 ? "num" : null, text: t })))),
    h("tbody", {}, rows.map((r) => {
      const open = !r.resolved_at;
      const lasted = open
        ? fmtSinceDuration(r.started_at) + " (berlangsung)"
        : fmtSinceDuration(new Date(Date.now() - (new Date(r.resolved_at) - new Date(r.started_at))).toISOString());
      return h("tr", {},
        h("td", {}, statusBadge(open ? (r.severity === "HIGH" || r.severity === "CRITICAL" ? "red" : "yellow") : "green", open ? "Berlangsung" : "Selesai")),
        h("td", { text: fmtTime(r.started_at) }),
        h("td", { text: lasted }),
        h("td", { class: "num", text: nf.format(r.count) }),
        h("td", { text: incidentCodes(r.codes, 4) }));
    })));
}

// historyTable lists liveness changes newest first, each with how long that
// state lasted (until the next change, or until now for the current one).
function historyTable(rows) {
  if (!rows.length) return h("p", { class: "muted", text: "Belum ada perubahan status tercatat." });
  return h("table", {},
    h("thead", {}, h("tr", {}, ["Status", "Mulai", "Lama"].map((t) => h("th", { scope: "col", text: t })))),
    h("tbody", {}, rows.map((r, i) => {
      const end = i === 0 ? null : rows[i - 1].since;
      const lasted = end
        ? fmtSinceDuration(new Date(Date.now() - (new Date(end) - new Date(r.since))).toISOString())
        : fmtSinceDuration(r.since) + " (sekarang)";
      return h("tr", {},
        h("td", {}, statusBadge(r.status === "ONLINE" ? "green" : r.status === "STALE" ? "yellow" : "red", STATUS_TEXT[r.status] || r.status)),
        h("td", { text: fmtTime(r.since) }),
        h("td", { text: lasted }));
    })));
}

function summaryTable(rows, deviceId) {
  if (!rows.length) return h("p", { class: "muted", text: `Tidak ada event ${dayPhrase()}.` });
  return h("table", {},
    h("thead", {}, h("tr", {}, ["Masalah", "Kode", "Severity", "Jumlah", "Terakhir"].map((t, i) => h("th", { scope: "col", class: i === 3 ? "num" : null, text: t })))),
    h("tbody", {}, rows.map((r) => h("tr", {},
      h("td", {}, h("a", { class: "ev-link", href: "#/events?device_id=" + encodeURIComponent(deviceId) + "&error_code=" + encodeURIComponent(r.error_code) },
        eventLabel(r.event), " ", h("span", { class: "muted small mono", text: r.event }))),
      h("td", { class: "mono", title: r.error_code, text: shortCode(r.error_code) }),
      h("td", {}, sevBadge(r.severity)),
      h("td", { class: "num", text: nf.format(r.count) }),
      h("td", {}, agoEl(r.last_seen))))));
}
