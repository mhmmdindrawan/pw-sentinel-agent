# SDK Rust — Parkways Sentinel

Kirim error dari layanan Rust ke Parkways Sentinel. Layanan tampil di dashboard
pada bagian **Aplikasi**. Butuh Rust ≥ 1.70 dan tidak butuh async runtime:
pengiriman berjalan di satu thread latar belakang. Pemanggilan `error()` tidak
pernah memblokir dan tidak pernah panic.

Perilakunya sama dengan SDK lain (lihat `docs/protocol-v1.md`, "SDK requirements"):
outbox persisten, kirim per batch, jeda ulang 1 sampai 60 detik, penggabungan
error berulang selama 60 detik, `SENTINEL_GAP` setelah koneksi pulih, dan
heartbeat setiap menit.

## Pasang

`Cargo.toml` aplikasi (dari repo git, tanpa crates.io):

```toml
[dependencies]
parkways-sentinel = { git = "https://github.com/mhmmdindrawan/pw-sentinel-agent", package = "parkways-sentinel" }
```

Atau dari salinan lokal: `parkways-sentinel = { path = "../parkways-sentinel-agent/sdk/rust" }`.

## Environment

```bash
SENTINEL_AGENT_URL=http://100.80.1.5:8787   # server Sentinel lokasi (Tailscale/LAN)
SENTINEL_DEVICE_ID=BAD-PAYAPI-01            # unik per instance
SENTINEL_GATE=PAYAPI                        # label aplikasi: huruf besar/angka, ≤ 16
SENTINEL_KIND=server                        # web | server | desktop | mobile | service
SENTINEL_OUTBOX=/var/lib/payapi/sentinel-outbox.json   # disarankan: event selamat saat restart
SENTINEL_SITE_KEY=...                       # hanya untuk daftar pertama kali; simpan sebagai secret
```

## Contoh

```rust
use parkways_sentinel::{connect, Fields, Options};
use std::time::Duration;

fn main() {
    // Daftar sekali dengan site key; token disimpan di file (mode 600).
    let sentinel = connect(
        Options { app_version: env!("CARGO_PKG_VERSION").into(), auto_beat: true, ..Options::default() },
        "/var/lib/payapi/.sentinel-token",
    ).expect("sentinel");
    sentinel.install_panic_hook(); // panic → APP_CRASHED

    sentinel.error("PAYMENT_TIMEOUT", Fields {
        message: Some("bank tidak menjawab 30 detik".into()),
        severity: Some("HIGH".into()),
        ..Fields::default()
    });
    sentinel.api_error("/bank/charge", Some(502), Some(Duration::from_millis(812)), Fields::default());
    if let Err(e) = charge() {
        sentinel.exception(&e, Fields::default());
    }

    sentinel.close(Duration::from_secs(2)); // saat shutdown
}
```

`Client` murah untuk di-`clone()` dan aman dipakai bersama di banyak thread
atau task tokio. Gunakan `auto_beat: true` untuk layanan tanpa loop utama.
Untuk program yang punya loop, panggil `beat()` di dalam loop itu supaya
aplikasi yang macet terlihat *Mati* di dashboard.

**Jangan** memasukkan password, nomor kartu, atau token ke `message`/`context`.

## Uji

```bash
cargo test                                # unit test (fake agent)
node sdk/conformance/run.mjs rust         # terhadap agent asli
```
