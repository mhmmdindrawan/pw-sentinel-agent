//! Performs one scenario of sdk/conformance/run.mjs against a real agent
//! and prints one JSON line.

use parkways_sentinel::{enroll, Client, EnrollOptions, Fields, Options};
use serde_json::{json, Value};
use std::time::Duration;

fn main() {
    let env = |k: &str| std::env::var(k).unwrap_or_default();
    let tag = env("CONF_TAG");
    let out = |v: Value| println!("{v}");
    let opts = || Options {
        base_url: env("SENTINEL_AGENT_URL"), device_id: env("SENTINEL_DEVICE_ID"),
        token: Some(env("SENTINEL_TOKEN")).filter(|t| !t.is_empty()), kind: env("SENTINEL_KIND"),
        gate: env("SENTINEL_GATE"), app_version: "9.9.9".into(), ..Options::default()
    };
    let msg = |m: &str| Fields { message: Some(m.into()), ..Fields::default() };
    let secs = Duration::from_secs;
    let ms = Duration::from_millis;
    match std::env::args().nth(1).unwrap_or_default().as_str() {
        "basic" => {
            let r = match enroll(&EnrollOptions {
                base_url: env("SENTINEL_AGENT_URL"), site_key: env("SENTINEL_SITE_KEY"), device_id: env("SENTINEL_DEVICE_ID"),
                gate: env("SENTINEL_GATE"), kind: env("SENTINEL_KIND"), gate_name: "Conformance Rust".into(),
                app_version: "9.9.9".into(), ..EnrollOptions::default()
            }) {
                Ok(r) => r,
                Err(e) => return out(json!({"ok": false, "error": e.to_string()})),
            };
            let c = Client::new(Options { token: Some(r.token.clone()), heartbeat_interval: Some(ms(300)), ..opts() });
            let mut ctx = serde_json::Map::new();
            ctx.insert("tag".into(), json!(tag));
            c.error("CONF_EVENT", Fields { severity: Some("MEDIUM".into()), context: Some(ctx), ..msg(&tag) });
            c.exception(&std::io::Error::new(std::io::ErrorKind::Other, format!("conformance {tag}")), Fields::default());
            c.api_error("/conformance", Some(500), Some(ms(42)), Fields::default());
            c.beat();
            let ok = c.flush(secs(5));
            std::thread::sleep(ms(800));
            c.close(secs(2));
            out(json!({"ok": ok, "token": r.token}));
        }
        "coalesce" => {
            let c = Client::new(Options { coalesce_window: Some(secs(1)), ..opts() });
            for _ in 0..5 {
                c.error("CONF_REPEAT", msg(&tag));
            }
            std::thread::sleep(ms(1600));
            out(json!({"ok": c.flush(secs(5))}));
            c.close(secs(2));
        }
        "outage" => {
            let c = Client::new(Options { max_backoff: secs(1), coalesce_window: None, ..opts() });
            for i in 1..=3 {
                c.error(&format!("CONF_OUTAGE_{i}"), msg(&tag));
            }
            out(json!({"ok": c.flush(secs(20))}));
            c.close(secs(2));
        }
        "persist-write" => {
            let c = Client::new(Options { outbox_path: Some(env("CONF_OUTBOX").into()), max_backoff: ms(500), ..opts() });
            c.error("CONF_PERSIST", msg(&tag));
            c.close(ms(500));
            out(json!({"ok": true, "pending": c.pending()}));
        }
        "persist-read" => {
            let c = Client::new(Options { outbox_path: Some(env("CONF_OUTBOX").into()), ..opts() });
            out(json!({"ok": c.flush(secs(5))}));
            c.close(secs(2));
        }
        "badtoken" => {
            let c = Client::new(Options { token: Some("wrong-token-for-conformance".into()), max_backoff: ms(300), ..opts() });
            c.error("CONF_BAD", msg(&tag));
            let delivered = c.flush(ms(1500));
            out(json!({"ok": !delivered, "pending": c.pending()}));
            c.close(ms(100));
        }
        s => {
            out(json!({"ok": false, "error": format!("unknown scenario {s}")}));
            std::process::exit(2);
        }
    }
}
