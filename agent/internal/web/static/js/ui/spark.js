// Tiny 24-hour error graph for a list row, like the "graph" column of an
// issue stream: one bar per hour, oldest left, the current hour last.
// Quiet hours are a faint baseline tick so the strip always reads as a
// day. Redrawn only when the counts change, so hover/focus survive polls.

import { h, svg } from "../core/dom.js";
import { lastReset } from "../core/period.js";

const W = 96, H = 26, N = 24, GAP = 1;

// spark() returns an element with update(counts, startHour). counts is up
// to 24 numbers, oldest first; startHour is the first bucket ("2026-11-27T09",
// UTC) so hours before a daily reset can be greyed out as "no data".
export function spark() {
  const el = h("span", { class: "spark" });
  let key = null;
  el.update = (counts, startHour) => {
    const c = Array.from({ length: N }, (_, i) => (counts && counts[i]) || 0);
    const k = c.join(",") + "|" + (startHour || "");
    if (k === key) return;
    key = k;
    const total = c.reduce((a, b) => a + b, 0);
    const max = Math.max(1, ...c);
    const slot = W / N, bw = slot - GAP;
    // Buckets that ended before the last daily wipe hold no data by design.
    const reset = lastReset();
    const start = startHour ? new Date(startHour + ":00:00Z").getTime() : 0;
    const root = svg("svg", { width: W, height: H, viewBox: `0 0 ${W} ${H}`, "aria-hidden": "true", focusable: "false" });
    c.forEach((n, i) => {
      const x = i * slot;
      const wiped = reset && start && start + (i + 1) * 3600e3 <= reset.getTime();
      if (!n) {
        root.append(svg("rect", { class: wiped ? "sp-off" : "sp-zero", x, y: H - 2, width: bw, height: 2 }));
        return;
      }
      const bh = Math.max(3, Math.round((n / max) * (H - 2)));
      root.append(svg("rect", { class: i === N - 1 ? "sp-bar sp-now" : "sp-bar", x, y: H - bh, width: bw, height: bh, rx: 1 }));
    });
    el.replaceChildren(root);
    el.title = total ? `${total} error dalam 24 jam, tertinggi ${max} dalam satu jam` : "Tidak ada error dalam 24 jam";
  };
  return el;
}
