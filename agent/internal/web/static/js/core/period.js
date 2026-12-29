// Time windows the dashboard offers, from the agent's retention settings
// (sent with the signed-in user). With a daily reset only today's data
// exists, so "24 jam", "7 hari" and "30 hari" would all quietly show the
// same rows: the dashboard says "hari ini (sejak 02.00)" instead.

let retention = { days: 0, daily_reset_at: "" };

export function setRetention(r) {
  retention = Object.assign({ days: 0, daily_reset_at: "" }, r || {});
}

// dailyReset is the configured reset clock ("02:00") or "".
export function dailyReset() {
  return retention.daily_reset_at || "";
}

const ALL = [["1h", "1 jam", 3600], ["24h", "24 jam", 86400], ["7d", "7 hari", 7 * 86400], ["30d", "30 hari", 30 * 86400]];

// ranges is the list for the "Rentang waktu" select: [value, label, seconds].
// "today" asks for everything still stored, i.e. since the last reset.
export function ranges() {
  const reset = dailyReset();
  if (reset) return [["1h", "1 jam", 3600], ["today", `Hari ini (sejak ${reset.replace(":", ".")})`, 0]];
  const max = retention.days > 0 ? retention.days * 86400 : Infinity;
  return ALL.filter((r) => r[2] <= 86400 || r[2] <= max);
}

export function defaultRange() {
  return dailyReset() ? "today" : "24h";
}

// rangeOf maps a value from the URL to one that is offered (an old link's
// "7d" becomes "today" on an agent that wipes daily).
export function rangeOf(v) {
  return ranges().some((r) => r[0] === v) ? v : defaultRange();
}

// sinceFor is the ISO start of a range. "today" reaches back over the whole
// retention so the server returns all it still holds.
export function sinceFor(v, now = Date.now()) {
  const r = ranges().find((x) => x[0] === v) || ranges()[0];
  const sec = r[2] || Math.max(retention.days || 0, 1) * 86400 + 86400;
  return new Date(now - sec * 1000).toISOString().replace(/\.\d+Z$/, "Z");
}

// dayWord labels the server's 24-hour windows (tiles, chart, summaries):
// "hari ini" when a daily reset leaves only today in them.
export function dayWord() {
  return dailyReset() ? "hari ini" : "24 jam";
}
export function dayPhrase() {
  return dailyReset() ? "hari ini" : "dalam 24 jam terakhir";
}

// lastReset is when the latest daily wipe happened, on this browser's clock
// (the site's screens run in the server's time zone), or null.
export function lastReset(now = new Date()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(dailyReset());
  if (!m) return null;
  const t = new Date(now);
  t.setHours(+m[1], +m[2], 0, 0);
  if (t > now) t.setDate(t.getDate() - 1);
  return t;
}

// sinceReset drops the hourly buckets that ended before the last wipe:
// they are empty by design, not quiet hours. Keeps at least one bucket.
export function sinceReset(hours, now = new Date()) {
  const r = lastReset(now);
  if (!r) return hours;
  const kept = hours.filter((x) => new Date(x.hour + ":00:00Z").getTime() + 3600e3 > r.getTime());
  return kept.length ? kept : hours.slice(-1);
}
