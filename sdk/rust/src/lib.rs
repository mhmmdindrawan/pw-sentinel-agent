//! Report errors from Rust services to a Parkways Sentinel agent.
//!
//! Same behaviour as every Sentinel SDK (docs/protocol-v1.md, "SDK
//! requirements"):
//!
//! - Calls return at once and never panic; a background thread sends.
//! - Events wait in an outbox (memory, or a JSON file with `outbox_path`)
//!   until the agent acknowledged them; each carries an `event_id`, so a
//!   retry is deduplicated by the agent.
//! - Failures back off 1 s, 2 s, 4 s … up to 60 s; a backlog drains in
//!   batches of up to 100.
//! - The same problem repeating within 60 s is sent once, then as one
//!   summary with a count.
//! - After an outage a `SENTINEL_GAP` event says how long and what was lost.
//! - A heartbeat goes out at most once a minute while `beat()` is called (or
//!   on its own with `auto_beat`).
//!
//! ```no_run
//! use parkways_sentinel::{connect, Fields, Options};
//! let s = connect(Options { app_version: "2.4.0".into(), auto_beat: true, ..Options::default() }, ".sentinel-token")
//!     .expect("sentinel");
//! s.install_panic_hook();
//! s.error("PAYMENT_TIMEOUT", Fields { message: Some("bank 30s".into()), severity: Some("HIGH".into()), ..Fields::default() });
//! s.close(std::time::Duration::from_secs(2));
//! ```

mod outbox;
mod util;

use outbox::{Outbox, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

/// Version of this SDK, sent with every heartbeat.
pub const VERSION: &str = "0.5.0";

const TICK: Duration = Duration::from_millis(500);
const MAX_BATCH: usize = 100;
const MAX_REQUESTS_PER_TICK: usize = 10;
const EXPIRE_EVERY: Duration = Duration::from_secs(60);
const PERSIST_EVERY: Duration = Duration::from_secs(1);
const MAX_STACK_LINES: usize = 60;

/// Events the registry rates HIGH or CRITICAL; kept longest when the outbox is full.
const HIGH_PRIORITY: &[&str] = &[
    "APP_CRASHED", "APP_EXCEPTION", "PAYMENT_TIMEOUT", "READER_DISCONNECTED", "READER_NOT_READY",
    "MQTT_CONNECT_FAILED", "GATEWAY_SILENT", "NETWORK_DISCONNECTED", "HTTP_SERVER_ERROR", "HTTP_TIMEOUT",
    "DATABASE_ERROR", "GATE_OPEN_FAILED", "PCLESS_DISCONNECTED",
];

/// The wire format of one event (docs/protocol-v1.md).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Event {
    pub event: String,
    pub device_id: String,
    pub event_id: String,
    pub occurred_at: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub severity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub device: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub transaction_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub retry_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub app_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub context: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub stack: Option<String>,
}

/// Optional parts of an event. Never put secrets in `message` or `context`.
#[derive(Clone, Debug, Default)]
pub struct Fields {
    pub message: Option<String>,
    pub category: Option<String>,
    /// INFO, LOW, MEDIUM, HIGH or CRITICAL; None = the registry's default.
    pub severity: Option<String>,
    /// Sub-device (reader, printer…), not the machine itself.
    pub device: Option<String>,
    pub transaction_ref: Option<String>,
    pub retry_count: Option<i64>,
    pub endpoint: Option<String>,
    pub http_status: Option<u16>,
    pub duration: Option<Duration>,
    pub app_version: Option<String>,
    pub stack: Option<String>,
    pub context: Option<Map<String, Value>>,
}

/// Called from the sender thread after a failed request.
pub type ErrorCallback = Arc<dyn Fn(&str, Option<&Event>) + Send + Sync>;

/// Client configuration. `Options::default()` reads nothing from the
/// environment; use [`Options::from_env`] or [`connect`] for that.
#[derive(Clone)]
pub struct Options {
    /// Unique per running instance, e.g. "BAD-PAYAPI-01".
    pub device_id: String,
    pub base_url: String,
    pub token: Option<String>,
    pub app_version: String,
    pub timeout: Duration,
    pub outbox_path: Option<PathBuf>,
    pub outbox_max_rows: usize,
    pub outbox_max_age: Duration,
    /// None disables coalescing.
    pub coalesce_window: Option<Duration>,
    /// None disables heartbeats.
    pub heartbeat_interval: Option<Duration>,
    pub max_backoff: Duration,
    pub batch_size: usize,
    pub platform: String,
    /// Gate code (kiosk) or the application's label (A–Z 0–9, ≤ 16).
    pub gate: String,
    pub gate_name: String,
    pub pos: String,
    pub transport: String,
    /// "kiosk", "web", "server", "desktop", "mobile" or "service".
    pub kind: String,
    /// Beat on a timer, for services without a main loop.
    pub auto_beat: bool,
    pub on_send_error: Option<ErrorCallback>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            device_id: String::new(),
            base_url: "http://127.0.0.1:8787".into(),
            token: None,
            app_version: String::new(),
            timeout: Duration::from_secs(2),
            outbox_path: None,
            outbox_max_rows: 10_000,
            outbox_max_age: Duration::from_secs(7 * 86_400),
            coalesce_window: Some(Duration::from_secs(60)),
            heartbeat_interval: Some(Duration::from_secs(60)),
            max_backoff: Duration::from_secs(60),
            batch_size: 50,
            platform: std::env::consts::OS.into(),
            gate: String::new(),
            gate_name: String::new(),
            pos: String::new(),
            transport: String::new(),
            kind: String::new(),
            auto_beat: false,
            on_send_error: None,
        }
    }
}

impl Options {
    /// Fills empty fields from SENTINEL_AGENT_URL, SENTINEL_DEVICE_ID,
    /// SENTINEL_TOKEN, SENTINEL_KIND, SENTINEL_GATE, SENTINEL_GATE_NAME and
    /// SENTINEL_OUTBOX.
    pub fn from_env(mut self) -> Self {
        let get = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        if let Some(v) = get("SENTINEL_AGENT_URL") {
            if self.base_url == Options::default().base_url {
                self.base_url = v;
            }
        }
        let fill = |dst: &mut String, k: &str| {
            if dst.is_empty() {
                if let Some(v) = get(k) {
                    *dst = v;
                }
            }
        };
        fill(&mut self.device_id, "SENTINEL_DEVICE_ID");
        fill(&mut self.kind, "SENTINEL_KIND");
        fill(&mut self.gate, "SENTINEL_GATE");
        fill(&mut self.gate_name, "SENTINEL_GATE_NAME");
        if self.token.is_none() {
            self.token = get("SENTINEL_TOKEN");
        }
        if self.outbox_path.is_none() {
            self.outbox_path = get("SENTINEL_OUTBOX").map(PathBuf::from);
        }
        self
    }
}

struct Window {
    start: Instant,
    count: u64,
    first: Option<String>,
    last: Option<String>,
    template: Event,
}

struct State {
    outbox: Outbox,
    windows: HashMap<String, Window>,
    dropped: u64,
    failures: u32,
    next_attempt: Option<Instant>,
    offline_since: Option<SystemTime>,
    dropped_at_offline: u64,
    pending_at_reconnect: usize,
    batch_supported: bool,
    heartbeat_supported: bool,
    last_beat: Option<Instant>,
    last_heartbeat: Option<Instant>,
    last_expire: Option<Instant>,
    last_persist: Instant,
    closed: bool,
    stop: bool,
    kicked: bool,
}

struct Inner {
    o: Options,
    agent: ureq::Agent,
    started: Instant,
    state: Mutex<State>,
    wake: Condvar,
}

/// Sends events to one agent. Cheap to clone; safe to share between threads.
#[derive(Clone)]
pub struct Client {
    inner: Arc<Inner>,
    worker: Arc<Mutex<Option<JoinHandle<()>>>>,
}

enum SendError {
    /// The agent refused this payload for good (4xx other than 401/404/408/429).
    Permanent(String),
    /// Worth retrying later; status 0 = no answer.
    Retry(u16, String),
}

impl Client {
    /// Starts a client and its sender thread. Call [`Client::close`] when done.
    pub fn new(mut o: Options) -> Client {
        o.base_url = o.base_url.trim_end_matches('/').to_string();
        o.batch_size = o.batch_size.clamp(1, MAX_BATCH);
        let (outbox, err) = Outbox::open(o.outbox_path.clone(), o.outbox_max_rows);
        let agent = ureq::AgentBuilder::new().timeout(o.timeout).build();
        let inner = Arc::new(Inner {
            agent,
            started: Instant::now(),
            state: Mutex::new(State {
                outbox,
                windows: HashMap::new(),
                dropped: 0,
                failures: 0,
                next_attempt: None,
                offline_since: None,
                dropped_at_offline: 0,
                pending_at_reconnect: 0,
                batch_supported: true,
                heartbeat_supported: true,
                last_beat: None,
                last_heartbeat: None,
                last_expire: None,
                last_persist: Instant::now(),
                closed: false,
                stop: false,
                kicked: false,
            }),
            wake: Condvar::new(),
            o,
        });
        if let Some(e) = err {
            inner.report(&format!("outbox unreadable, using memory: {e}"), None);
        }
        let worker_inner = inner.clone();
        let handle = std::thread::Builder::new()
            .name("parkways-sentinel".into())
            .spawn(move || worker_inner.run())
            .ok();
        Client { inner, worker: Arc::new(Mutex::new(handle)) }
    }

    /// Reports one event.
    pub fn error(&self, event: &str, f: Fields) {
        let o = &self.inner.o;
        let e = Event {
            event: event.to_string(),
            device_id: o.device_id.clone(),
            event_id: util::uuid4(),
            occurred_at: util::now_iso(),
            message: f.message,
            category: f.category,
            severity: f.severity,
            device: f.device,
            transaction_ref: f.transaction_ref,
            retry_count: f.retry_count,
            endpoint: f.endpoint,
            http_status: f.http_status,
            duration_ms: f.duration.map(|d| d.as_millis() as u64),
            app_version: f.app_version.or_else(|| non_empty(&o.app_version)),
            context: f.context.filter(|c| !c.is_empty()),
            stack: f.stack,
        };
        if let Ok(mut s) = self.inner.state.lock() {
            if s.closed {
                return;
            }
            if self.inner.coalesce(&mut s, &e) {
                self.inner.store(&mut s, vec![e]);
            }
            s.kicked = true;
        }
        self.inner.wake.notify_one();
    }

    /// A failed HTTP call: HTTP_TIMEOUT without status, HTTP_SERVER_ERROR for 5xx, else HTTP_CLIENT_ERROR.
    pub fn api_error(&self, endpoint: &str, status: Option<u16>, duration: Option<Duration>, mut f: Fields) {
        let event = match status {
            None => "HTTP_TIMEOUT",
            Some(s) if s >= 500 => "HTTP_SERVER_ERROR",
            Some(_) => "HTTP_CLIENT_ERROR",
        };
        f.category.get_or_insert_with(|| "API".into());
        f.endpoint = Some(endpoint.into());
        f.http_status = status;
        f.duration = duration;
        self.error(event, f);
    }

    /// An error with its source chain and the caller's backtrace (APP_EXCEPTION, HIGH).
    pub fn exception(&self, err: &(dyn std::error::Error + 'static), mut f: Fields) {
        if f.message.is_none() {
            let mut m = err.to_string();
            let mut src = err.source();
            while let Some(s) = src {
                m.push_str(": ");
                m.push_str(&s.to_string());
                src = s.source();
            }
            f.message = Some(util::cut(&m, 500));
        }
        if f.stack.is_none() {
            f.stack = Some(util::first_lines(&std::backtrace::Backtrace::force_capture().to_string(), MAX_STACK_LINES));
        }
        self.error("APP_EXCEPTION", f);
    }

    /// Records panics as APP_CRASHED (saved to the outbox file when set),
    /// then runs the previous hook, so the program panics as before.
    pub fn install_panic_hook(&self) {
        let inner = self.inner.clone();
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let c = Client { inner: inner.clone(), worker: Arc::new(Mutex::new(None)) };
            c.error("APP_CRASHED", Fields {
                severity: Some("CRITICAL".into()),
                message: Some(util::cut(&format!("panic: {info}"), 500)),
                stack: Some(util::first_lines(&std::backtrace::Backtrace::force_capture().to_string(), MAX_STACK_LINES)),
                ..Fields::default()
            });
            inner.persist(true);
            prev(info);
        }));
    }

    /// Marks the app alive; call it from the main loop.
    pub fn beat(&self) {
        if let Ok(mut s) = self.inner.state.lock() {
            s.last_beat = Some(Instant::now());
        }
    }

    /// Events not yet acknowledged by the agent.
    pub fn pending(&self) -> usize {
        self.inner.state.lock().map(|s| s.outbox.count()).unwrap_or(0)
    }

    /// Events discarded since start.
    pub fn dropped(&self) -> u64 {
        self.inner.state.lock().map(|s| s.dropped).unwrap_or(0)
    }

    /// Waits up to `timeout` for everything queued to be delivered; true if nothing is pending.
    pub fn flush(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.pending() == 0 {
                return true;
            }
            if let Ok(mut s) = self.inner.state.lock() {
                s.kicked = true;
            }
            self.inner.wake.notify_one();
            std::thread::sleep(Duration::from_millis(20));
        }
        self.pending() == 0
    }

    /// Last delivery attempt, then stop. Undelivered events stay in the outbox file for the next start.
    pub fn close(&self, timeout: Duration) {
        {
            let Ok(mut s) = self.inner.state.lock() else { return };
            if s.closed {
                return;
            }
            let summaries = self.inner.flush_windows(&mut s, true);
            self.inner.store(&mut s, summaries);
        }
        self.flush(timeout);
        if let Ok(mut s) = self.inner.state.lock() {
            s.closed = true;
            s.stop = true;
        }
        self.inner.wake.notify_one();
        if let Some(h) = self.worker.lock().ok().and_then(|mut w| w.take()) {
            let _ = h.join();
        }
        self.inner.persist(true);
    }
}

impl Inner {
    fn run(&self) {
        loop {
            {
                let Ok(s) = self.state.lock() else { return };
                let Ok((mut s, _)) = self.wake.wait_timeout_while(s, TICK, |s| !s.stop && !s.kicked) else { return };
                if s.stop {
                    return;
                }
                s.kicked = false;
            }
            self.tick();
        }
    }

    fn tick(&self) {
        let now = Instant::now();
        let ready = {
            let Ok(mut s) = self.state.lock() else { return };
            if self.o.auto_beat {
                s.last_beat = Some(now);
            }
            let summaries = self.flush_windows(&mut s, false);
            self.store(&mut s, summaries);
            if s.last_expire.map_or(true, |t| now - t >= EXPIRE_EVERY) {
                s.last_expire = Some(now);
                let cutoff = util::unix_ms().saturating_sub(self.o.outbox_max_age.as_millis() as u64);
                s.dropped += s.outbox.expire(cutoff) as u64;
            }
            s.next_attempt.map_or(true, |t| now >= t)
        };
        if ready {
            self.deliver();
        }
        let ready = self.state.lock().map(|s| s.next_attempt.map_or(true, |t| Instant::now() >= t)).unwrap_or(false);
        if ready {
            self.maybe_heartbeat();
        }
        let due = self.state.lock().map(|s| s.last_persist.elapsed() >= PERSIST_EVERY).unwrap_or(false);
        if due {
            self.persist(false);
        }
    }

    fn persist(&self, force: bool) {
        let job = {
            let Ok(mut s) = self.state.lock() else { return };
            s.last_persist = Instant::now();
            s.outbox.snapshot(force)
        };
        if let Some((path, bytes)) = job {
            if let Err(e) = outbox::write_atomic(&path, &bytes) {
                if let Ok(mut s) = self.state.lock() {
                    s.outbox.mark_dirty();
                }
                self.report(&format!("outbox write: {e}"), None);
            }
        }
    }

    fn store(&self, s: &mut State, evs: Vec<Event>) {
        if evs.is_empty() {
            return;
        }
        let rows = evs.into_iter().map(|e| {
            let sev = e.severity.as_deref().unwrap_or("").to_ascii_uppercase();
            let high = HIGH_PRIORITY.contains(&e.event.as_str()) || sev == "HIGH" || sev == "CRITICAL";
            (e, high as u8)
        });
        s.dropped += s.outbox.add(rows.collect(), util::unix_ms()) as u64;
    }

    fn coalesce(&self, s: &mut State, e: &Event) -> bool {
        let Some(win) = self.o.coalesce_window else { return true };
        let key = format!(
            "{}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}",
            e.event,
            e.device.as_deref().unwrap_or(""),
            e.category.as_deref().unwrap_or(""),
            e.endpoint.as_deref().unwrap_or(""),
            e.http_status.map(|v| v.to_string()).unwrap_or_default()
        );
        let now = Instant::now();
        match s.windows.get_mut(&key) {
            Some(w) if now - w.start < win => {
                w.count += 1;
                w.last = Some(e.occurred_at.clone());
                if w.first.is_none() {
                    w.first = Some(e.occurred_at.clone());
                }
                false
            }
            _ => {
                let old = s.windows.insert(key, Window { start: now, count: 0, first: None, last: None, template: e.clone() });
                if let Some(summary) = old.and_then(close_window) {
                    self.store(s, vec![summary]);
                }
                true
            }
        }
    }

    fn flush_windows(&self, s: &mut State, force: bool) -> Vec<Event> {
        let win = self.o.coalesce_window.unwrap_or(Duration::ZERO);
        let now = Instant::now();
        let keys: Vec<String> = s.windows.iter().filter(|(_, w)| force || now - w.start >= win).map(|(k, _)| k.clone()).collect();
        keys.into_iter().filter_map(|k| s.windows.remove(&k).and_then(close_window)).collect()
    }

    fn deliver(&self) {
        for _ in 0..MAX_REQUESTS_PER_TICK {
            let rows: Vec<Row> = {
                let Ok(mut s) = self.state.lock() else { return };
                let n = if s.batch_supported { self.o.batch_size } else { 1 };
                let rows = s.outbox.peek(n);
                if rows.is_empty() {
                    return;
                }
                if s.offline_since.is_some() {
                    s.pending_at_reconnect = s.outbox.count();
                }
                rows
            };
            let result = if rows.len() > 1 { self.send_batch(&rows) } else { self.send_one(&rows[0]) };
            match result {
                Err(msg) => {
                    self.on_failure(&msg, Some(&rows[0].payload));
                    return;
                }
                Ok((done, retry)) => {
                    if let Ok(mut s) = self.state.lock() {
                        s.outbox.delete(&done);
                    }
                    if !retry.is_empty() {
                        self.on_failure(&format!("agent asked to retry {} event(s)", retry.len()), Some(&rows[0].payload));
                        return;
                    }
                    self.on_success();
                }
            }
        }
    }

    fn send_one(&self, r: &Row) -> Result<(Vec<u64>, Vec<u64>), String> {
        match self.post("/v1/events", &serde_json::to_value(&r.payload).unwrap_or(Value::Null)) {
            Ok(_) => Ok((vec![r.id], vec![])),
            Err(SendError::Permanent(m)) => {
                if let Ok(mut s) = self.state.lock() {
                    s.dropped += 1;
                }
                self.report(&m, Some(&r.payload));
                Ok((vec![r.id], vec![]))
            }
            Err(SendError::Retry(_, m)) => Err(m),
        }
    }

    fn send_batch(&self, rows: &[Row]) -> Result<(Vec<u64>, Vec<u64>), String> {
        let body = json!({ "events": rows.iter().map(|r| &r.payload).collect::<Vec<_>>() });
        let resp = match self.post("/v1/events/batch", &body) {
            Ok(v) => v,
            Err(SendError::Permanent(_)) | Err(SendError::Retry(404, _)) => {
                // Refused as a whole, or an agent without the batch endpoint: one by one.
                if let Ok(mut s) = self.state.lock() {
                    s.batch_supported = false;
                }
                return Ok((vec![], vec![]));
            }
            Err(SendError::Retry(_, m)) => return Err(m),
        };
        let results = resp.get("results").and_then(|r| r.as_array()).filter(|r| r.len() == rows.len());
        let Some(results) = results else { return Err("malformed batch response".into()) };
        let (mut done, mut retry) = (vec![], vec![]);
        for (r, res) in rows.iter().zip(results) {
            if res.get("status").and_then(Value::as_str) == Some("error") {
                if res.get("retryable").and_then(Value::as_bool).unwrap_or(false) {
                    retry.push(r.id);
                    continue;
                }
                if let Ok(mut s) = self.state.lock() {
                    s.dropped += 1;
                }
                self.report(res.get("error").and_then(Value::as_str).unwrap_or("rejected"), Some(&r.payload));
            }
            done.push(r.id);
        }
        Ok((done, retry))
    }

    fn maybe_heartbeat(&self) {
        let body = {
            let Ok(mut s) = self.state.lock() else { return };
            let (Some(interval), Some(beat)) = (self.o.heartbeat_interval, s.last_beat) else { return };
            if !s.heartbeat_supported {
                return;
            }
            let now = Instant::now();
            if let Some(last) = s.last_heartbeat {
                if beat <= last || now - last < interval {
                    return; // no beat since the last one (app may be hung), or too soon
                }
            }
            let mut b = json!({
                "device_id": self.o.device_id, "sdk_version": VERSION, "uptime_s": self.started.elapsed().as_secs(),
                "outbox_pending": s.outbox.count(), "outbox_dropped": s.dropped, "sent_at": util::now_iso(),
                "platform": self.o.platform,
            });
            for (k, v) in [("gate", &self.o.gate), ("gate_name", &self.o.gate_name), ("pos", &self.o.pos),
                ("transport", &self.o.transport), ("kind", &self.o.kind), ("app_version", &self.o.app_version)] {
                if !v.is_empty() {
                    b[k] = Value::String(v.clone());
                }
            }
            if s.offline_since.is_some() {
                s.pending_at_reconnect = s.outbox.count();
            }
            (b, now)
        };
        match self.post("/v1/heartbeat", &body.0) {
            Ok(_) => {
                if let Ok(mut s) = self.state.lock() {
                    s.last_heartbeat = Some(body.1);
                }
                self.on_success();
            }
            Err(SendError::Retry(404, _)) => {
                if let Ok(mut s) = self.state.lock() {
                    s.heartbeat_supported = false; // agent predates heartbeats: not an outage
                }
            }
            Err(SendError::Retry(_, m)) | Err(SendError::Permanent(m)) => self.on_failure(&m, None),
        }
    }

    fn post(&self, path: &str, body: &Value) -> Result<Value, SendError> {
        let mut req = self.agent.post(&format!("{}{}", self.o.base_url, path)).set("Content-Type", "application/json");
        if let Some(t) = self.o.token.as_deref().filter(|t| !t.is_empty()) {
            req = req.set("Authorization", &format!("Bearer {t}"));
        }
        match req.send_json(body) {
            Ok(resp) => Ok(resp.into_json::<Value>().unwrap_or(Value::Null)),
            Err(ureq::Error::Status(code, resp)) => {
                let detail = resp.into_json::<Value>().ok().and_then(|v| v.get("error").and_then(Value::as_str).map(String::from)).unwrap_or_default();
                let msg = if detail.is_empty() { format!("HTTP {code} from agent") } else { format!("HTTP {code} from agent: {detail}") };
                // 401: token not (yet) known; 404: endpoint missing; 408/429/5xx:
                // agent trouble — all worth retrying. Other 4xx: payload unacceptable.
                if (400..500).contains(&code) && ![401, 404, 408, 429].contains(&code) {
                    Err(SendError::Permanent(msg))
                } else {
                    Err(SendError::Retry(code, msg))
                }
            }
            Err(e) => Err(SendError::Retry(0, e.to_string())),
        }
    }

    fn on_failure(&self, msg: &str, ev: Option<&Event>) {
        if let Ok(mut s) = self.state.lock() {
            s.failures += 1;
            let delay = Duration::from_secs(1u64 << (s.failures - 1).min(20)).min(self.o.max_backoff);
            s.next_attempt = Some(Instant::now() + delay);
            if s.offline_since.is_none() {
                s.offline_since = Some(SystemTime::now());
                s.dropped_at_offline = s.dropped;
            }
        }
        self.report(msg, ev);
    }

    fn on_success(&self) {
        let Ok(mut s) = self.state.lock() else { return };
        s.failures = 0;
        s.next_attempt = None;
        let Some(since) = s.offline_since.take() else { return };
        let offline = since.elapsed().map(|d| d.as_secs()).unwrap_or(0);
        let lost = s.dropped - s.dropped_at_offline;
        let held = std::mem::take(&mut s.pending_at_reconnect);
        let mut ctx = Map::new();
        ctx.insert("offline_seconds".into(), json!(offline));
        ctx.insert("pending_at_reconnect".into(), json!(held));
        ctx.insert("dropped".into(), json!(lost));
        let gap = Event {
            event: "SENTINEL_GAP".into(),
            device_id: self.o.device_id.clone(),
            event_id: util::uuid4(),
            occurred_at: util::now_iso(),
            message: Some(format!("agent unreachable for {offline}s; {held} event(s) held and now delivered, {lost} lost")),
            severity: (lost > 0).then(|| "MEDIUM".to_string()),
            app_version: non_empty(&self.o.app_version),
            context: Some(ctx),
            category: None,
            device: None,
            transaction_ref: None,
            retry_count: None,
            endpoint: None,
            http_status: None,
            duration_ms: None,
            stack: None,
        };
        self.store(&mut s, vec![gap]);
    }

    fn report(&self, msg: &str, ev: Option<&Event>) {
        if let Some(cb) = &self.o.on_send_error {
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| cb(msg, ev)));
        }
    }
}

fn close_window(w: Window) -> Option<Event> {
    if w.count == 0 {
        return None;
    }
    let mut s = w.template;
    s.event_id = util::uuid4();
    s.occurred_at = w.last.clone().unwrap_or_default();
    s.message = Some(format!("repeated {} more time(s) after the first report", w.count));
    let mut ctx = s.context.take().unwrap_or_default();
    ctx.insert("coalesced_count".into(), json!(w.count));
    ctx.insert("first_seen".into(), json!(w.first));
    ctx.insert("last_seen".into(), json!(w.last));
    s.context = Some(ctx);
    Some(s)
}

fn non_empty(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

// ---------------------------------------------------------------------
// Enrollment.

/// What enroll() sends about this instance.
#[derive(Clone, Debug, Default)]
pub struct EnrollOptions {
    pub base_url: String,
    /// The location's site key; used for this call only, never logged.
    pub site_key: String,
    pub device_id: String,
    pub gate: String,
    pub kind: String,
    pub pos: String,
    pub gate_name: String,
    pub platform: String,
    pub app_version: String,
}

/// The agent's answer; `token` must be kept by the app.
#[derive(Clone, Debug, Deserialize)]
pub struct EnrollResult {
    pub device_id: String,
    pub location: String,
    pub gate: String,
    #[serde(default)]
    pub pos: Option<String>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub site_name: Option<String>,
    pub token: String,
}

/// `status` is the HTTP status when the agent answered (401 wrong key, 404 enrollment off, 409 managed by hand).
#[derive(Debug)]
pub struct EnrollError {
    pub status: Option<u16>,
    pub message: String,
}

impl std::fmt::Display for EnrollError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for EnrollError {}

fn enroll_err(status: Option<u16>, message: impl Into<String>) -> EnrollError {
    EnrollError { status, message: message.into() }
}

/// Registers this instance with the site's agent and returns its token.
/// Enrolling the same device_id again issues a new token (the old one stops working).
pub fn enroll(o: &EnrollOptions) -> Result<EnrollResult, EnrollError> {
    let mut body = json!({
        "site_key": o.site_key, "device_id": o.device_id, "gate": o.gate,
        "platform": if o.platform.is_empty() { std::env::consts::OS } else { &o.platform },
    });
    for (k, v) in [("kind", &o.kind), ("pos", &o.pos), ("gate_name", &o.gate_name), ("app_version", &o.app_version)] {
        if !v.is_empty() {
            body[k] = Value::String(v.clone());
        }
    }
    let url = format!("{}/v1/enroll", o.base_url.trim_end_matches('/'));
    match ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build().post(&url).send_json(body) {
        Ok(resp) => resp.into_json::<EnrollResult>().map_err(|_| enroll_err(None, "enroll failed: malformed response")),
        Err(ureq::Error::Status(code, resp)) => {
            let detail = resp.into_json::<Value>().ok().and_then(|v| v.get("error").and_then(Value::as_str).map(String::from)).unwrap_or_default();
            Err(enroll_err(Some(code), format!("enroll failed: HTTP {code} {detail}").trim().to_string()))
        }
        Err(e) => Err(enroll_err(None, format!("enroll failed: {e}"))),
    }
}

/// The usual way to start: options completed from the environment (see
/// [`Options::from_env`]). Without a token it reads `token_file`, or enrolls
/// once with SENTINEL_SITE_KEY and saves the token there (mode 600 on Unix).
pub fn connect(o: Options, token_file: &str) -> Result<Client, EnrollError> {
    let mut o = o.from_env();
    if o.device_id.is_empty() {
        return Err(enroll_err(None, "SENTINEL_DEVICE_ID is not set"));
    }
    if o.token.is_none() {
        o.token = std::fs::read_to_string(token_file).ok().map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
    }
    if o.token.is_none() {
        let key = std::env::var("SENTINEL_SITE_KEY").ok().filter(|k| !k.is_empty())
            .ok_or_else(|| enroll_err(None, "no SENTINEL_TOKEN and no SENTINEL_SITE_KEY to enroll with"))?;
        if o.gate.is_empty() {
            return Err(enroll_err(None, "SENTINEL_GATE is not set (gate code or application label)"));
        }
        let r = enroll(&EnrollOptions {
            base_url: o.base_url.clone(), site_key: key, device_id: o.device_id.clone(), gate: o.gate.clone(),
            kind: o.kind.clone(), pos: o.pos.clone(), gate_name: o.gate_name.clone(), platform: o.platform.clone(),
            app_version: o.app_version.clone(),
        })?;
        outbox::write_private(std::path::Path::new(token_file), format!("{}\n", r.token).as_bytes())
            .map_err(|e| enroll_err(None, format!("enrolled, but could not save the token: {e}")))?;
        o.token = Some(r.token);
    }
    Ok(Client::new(o))
}
