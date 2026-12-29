//! Tests against a tiny in-process fake agent.

use parkways_sentinel::{enroll, Client, EnrollOptions, Fields, Options};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone)]
struct Fake {
    url: String,
    log: Arc<Mutex<Vec<(String, String, Value)>>>, // path, auth, body
    mode: Arc<Mutex<&'static str>>,                // ok | down | bad | unauth | nobatch
}

impl Fake {
    fn start() -> Fake {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let f = Fake {
            url: format!("http://{}", l.local_addr().unwrap()),
            log: Arc::default(),
            mode: Arc::new(Mutex::new("ok")),
        };
        let g = f.clone();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let g = g.clone();
                std::thread::spawn(move || g.serve(s));
            }
        });
        f
    }

    fn serve(&self, mut s: std::net::TcpStream) {
        let mut r = BufReader::new(s.try_clone().unwrap());
        let mut line = String::new();
        if r.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let path = line.split_whitespace().nth(1).unwrap_or("").to_string();
        let (mut len, mut auth) = (0usize, String::new());
        loop {
            let mut h = String::new();
            r.read_line(&mut h).unwrap();
            let h = h.trim_end();
            if h.is_empty() {
                break;
            }
            let (k, v) = h.split_once(':').unwrap_or((h, ""));
            match k.to_ascii_lowercase().as_str() {
                "content-length" => len = v.trim().parse().unwrap_or(0),
                "authorization" => auth = v.trim().to_string(),
                _ => {}
            }
        }
        let mut body = vec![0; len];
        r.read_exact(&mut body).unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        self.log.lock().unwrap().push((path.clone(), auth, body.clone()));
        let mode = *self.mode.lock().unwrap();
        let (code, resp) = match (mode, path.as_str()) {
            ("down", _) => (503, json!({"error": "down"})),
            ("bad", _) => (400, json!({"error": "bad payload"})),
            ("unauth", _) => (401, json!({"error": "invalid token"})),
            ("nobatch", "/v1/events/batch") => (404, json!({"error": "not found"})),
            (_, "/v1/enroll") if body["site_key"] != "site-key-0123456789abcdef" => (401, json!({"error": "invalid site key"})),
            (_, "/v1/enroll") => (201, json!({"device_id": body["device_id"], "location": "PCC", "gate": body["gate"], "kind": body["kind"], "token": "tok-1"})),
            (_, "/v1/events/batch") => {
                let n = body["events"].as_array().map_or(0, |a| a.len());
                (200, json!({"results": (0..n).map(|i| json!({"index": i, "status": "created"})).collect::<Vec<_>>()}))
            }
            (_, "/v1/heartbeat") => (200, json!({"status": "ok"})),
            _ => (201, json!({"status": "created"})),
        };
        let b = resp.to_string();
        let _ = write!(s, "HTTP/1.1 {code} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{b}", b.len());
    }

    fn set(&self, m: &'static str) {
        *self.mode.lock().unwrap() = m;
    }

    fn paths(&self) -> Vec<String> {
        self.log.lock().unwrap().iter().map(|r| r.0.clone()).collect()
    }

    fn events(&self) -> Vec<Value> {
        let mut out = vec![];
        for (p, _, b) in self.log.lock().unwrap().iter() {
            match p.as_str() {
                "/v1/events" => out.push(b.clone()),
                "/v1/events/batch" => out.extend(b["events"].as_array().cloned().unwrap_or_default()),
                _ => {}
            }
        }
        out
    }
}

fn opts(f: &Fake) -> Options {
    Options { device_id: "PCC-API-01".into(), base_url: f.url.clone(), ..Options::default() }
}

fn msg(m: &str) -> Fields {
    Fields { message: Some(m.into()), ..Fields::default() }
}

#[test]
fn event_reaches_agent_with_token_and_ids() {
    let f = Fake::start();
    let c = Client::new(Options { token: Some("t1".into()), app_version: "1.2.0".into(), ..opts(&f) });
    let mut ctx = serde_json::Map::new();
    ctx.insert("order".into(), json!(12));
    c.error("CHECKOUT_FAILED", Fields { context: Some(ctx), severity: Some("HIGH".into()), ..msg("kartu ditolak") });
    assert!(c.flush(Duration::from_secs(3)));
    let e = &f.events()[0];
    assert_eq!(e["event"], "CHECKOUT_FAILED");
    assert_eq!(e["app_version"], "1.2.0");
    assert_eq!(e["context"]["order"], 12);
    assert_eq!(e["event_id"].as_str().unwrap().len(), 36);
    assert!(e.get("stack").is_none(), "no nulls on the wire: {e}");
    assert_eq!(f.log.lock().unwrap()[0].1, "Bearer t1");
    c.close(Duration::from_secs(1));
}

#[test]
fn exception_and_api_error_details() {
    let f = Fake::start();
    let c = Client::new(Options { coalesce_window: None, ..opts(&f) });
    let err = std::io::Error::new(std::io::ErrorKind::Other, "disk full");
    c.exception(&err, Fields::default());
    c.api_error("/api/pay", Some(502), Some(Duration::from_millis(812)), Fields::default());
    c.api_error("/api/pay", None, None, Fields::default());
    assert!(c.flush(Duration::from_secs(3)));
    let ev = f.events();
    assert_eq!(ev[0]["event"], "APP_EXCEPTION");
    assert_eq!(ev[0]["message"], "disk full");
    assert!(ev[0]["stack"].as_str().unwrap().contains("client"), "{}", ev[0]["stack"]);
    assert_eq!(ev[1]["event"], "HTTP_SERVER_ERROR");
    assert_eq!(ev[1]["http_status"], 502);
    assert_eq!(ev[1]["duration_ms"], 812);
    assert_eq!(ev[1]["category"], "API");
    assert_eq!(ev[2]["event"], "HTTP_TIMEOUT");
    c.close(Duration::from_secs(1));
}

#[test]
fn outage_keeps_events_then_batch_and_gap() {
    let f = Fake::start();
    f.set("down");
    let c = Client::new(Options { coalesce_window: None, max_backoff: Duration::from_millis(300), ..opts(&f) });
    for i in 0..5 {
        c.error(&format!("E{i}"), Fields::default());
    }
    assert!(!c.flush(Duration::from_millis(800)));
    assert_eq!(c.pending(), 5);
    f.set("ok");
    assert!(c.flush(Duration::from_secs(5)));
    let names: Vec<String> = f.events().iter().map(|e| e["event"].as_str().unwrap().to_string()).collect();
    for n in ["E0", "E1", "E2", "E3", "E4", "SENTINEL_GAP"] {
        assert!(names.contains(&n.to_string()), "{n} missing in {names:?}");
    }
    let gap = f.events().into_iter().find(|e| e["event"] == "SENTINEL_GAP").unwrap();
    assert_eq!(gap["context"]["pending_at_reconnect"], 5);
    assert_eq!(gap["context"]["dropped"], 0);
    assert!(f.paths().contains(&"/v1/events/batch".to_string()));
    c.close(Duration::from_secs(1));
}

#[test]
fn batch_404_falls_back_to_single_events() {
    let f = Fake::start();
    f.set("down");
    let c = Client::new(Options { coalesce_window: None, max_backoff: Duration::from_millis(200), ..opts(&f) });
    for i in 0..3 {
        c.error(&format!("E{i}"), Fields::default());
    }
    std::thread::sleep(Duration::from_millis(300));
    f.set("nobatch");
    assert!(c.flush(Duration::from_secs(5)));
    assert!(f.paths().iter().filter(|p| *p == "/v1/events").count() >= 3);
    c.close(Duration::from_secs(1));
}

#[test]
fn unauthorized_keeps_events_bad_request_drops() {
    let f = Fake::start();
    f.set("unauth");
    let c = Client::new(Options { max_backoff: Duration::from_millis(100), ..opts(&f) });
    c.error("KEEP_ME", Fields::default());
    assert!(!c.flush(Duration::from_millis(600)));
    assert_eq!(c.pending(), 1);
    c.close(Duration::from_millis(100));

    f.set("bad");
    let errs = Arc::new(Mutex::new(vec![]));
    let e2 = errs.clone();
    let c = Client::new(Options { on_send_error: Some(Arc::new(move |m: &str, _| e2.lock().unwrap().push(m.to_string()))), ..opts(&f) });
    c.error("BROKEN", Fields::default());
    assert!(c.flush(Duration::from_secs(3)));
    assert_eq!(c.dropped(), 1);
    assert!(errs.lock().unwrap()[0].contains("400"));
    c.close(Duration::from_secs(1));
}

#[test]
fn repeats_are_coalesced_into_one_summary() {
    let f = Fake::start();
    let c = Client::new(Options { coalesce_window: Some(Duration::from_millis(400)), ..opts(&f) });
    for _ in 0..6 {
        c.error("READER_NOT_READY", msg("poll"));
    }
    std::thread::sleep(Duration::from_millis(1200));
    assert!(c.flush(Duration::from_secs(3)));
    let ev = f.events();
    assert_eq!(ev.len(), 2, "{ev:?}");
    assert_eq!(ev[1]["context"]["coalesced_count"], 5);
    assert_eq!(ev[1]["message"], "repeated 5 more time(s) after the first report");
    c.close(Duration::from_secs(1));
}

#[test]
fn heartbeat_only_after_beat_and_carries_identity() {
    let f = Fake::start();
    let c = Client::new(Options {
        kind: "server".into(), gate: "PAYAPI".into(), gate_name: "Payment API".into(),
        heartbeat_interval: Some(Duration::from_millis(300)), ..opts(&f)
    });
    std::thread::sleep(Duration::from_millis(900));
    assert!(!f.paths().contains(&"/v1/heartbeat".to_string()), "heartbeat without beat");
    c.beat();
    std::thread::sleep(Duration::from_millis(1200));
    let hbs: Vec<Value> = f.log.lock().unwrap().iter().filter(|r| r.0 == "/v1/heartbeat").map(|r| r.2.clone()).collect();
    assert_eq!(hbs.len(), 1, "one beat → one heartbeat");
    assert_eq!(hbs[0]["kind"], "server");
    assert_eq!(hbs[0]["gate"], "PAYAPI");
    assert_eq!(hbs[0]["sdk_version"], parkways_sentinel::VERSION);
    c.close(Duration::from_secs(1));
}

#[test]
fn persistent_outbox_survives_restart() {
    let f = Fake::start();
    f.set("down");
    let path = std::env::temp_dir().join(format!("sentinel-rs-test-{}.json", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let c = Client::new(Options { outbox_path: Some(path.clone()), ..opts(&f) });
    c.error("SURVIVOR", Fields::default());
    c.close(Duration::from_millis(300));
    assert!(std::fs::read_to_string(&path).unwrap().contains("SURVIVOR"));
    f.set("ok");
    let c = Client::new(Options { outbox_path: Some(path.clone()), ..opts(&f) });
    assert_eq!(c.pending(), 1);
    assert!(c.flush(Duration::from_secs(3)));
    assert!(f.events().iter().any(|e| e["event"] == "SURVIVOR"));
    c.close(Duration::from_secs(1));
    let _ = std::fs::remove_file(&path);
}

#[test]
fn calls_never_panic_without_agent() {
    let c = Client::new(Options { device_id: "X".into(), base_url: "http://127.0.0.1:1".into(), timeout: Duration::from_millis(200), ..Options::default() });
    c.error("X", Fields::default());
    c.api_error("/x", None, None, Fields::default());
    c.beat();
    assert!(!c.flush(Duration::from_millis(300)));
    c.close(Duration::from_millis(100));
    c.error("AFTER_CLOSE", Fields::default()); // ignored, no panic
    c.close(Duration::from_millis(100));
}

#[test]
fn enroll_sends_kind_and_reports_status() {
    let f = Fake::start();
    let r = enroll(&EnrollOptions {
        base_url: f.url.clone(), site_key: "site-key-0123456789abcdef".into(), device_id: "PCC-API-01".into(),
        gate: "PAYAPI".into(), kind: "server".into(), ..EnrollOptions::default()
    }).unwrap();
    assert_eq!(r.token, "tok-1");
    assert_eq!(f.log.lock().unwrap()[0].2["kind"], "server");
    let e = enroll(&EnrollOptions { base_url: f.url.clone(), site_key: "wrong".into(), device_id: "x".into(), gate: "G01".into(), ..EnrollOptions::default() }).unwrap_err();
    assert_eq!(e.status, Some(401));
}
