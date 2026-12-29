# SDK Parkways Sentinel

Pilih SDK sesuai bahasa aplikasi. Semuanya berperilaku sama (lihat
`docs/protocol-v1.md`, bagian "SDK requirements") dan lulus uji
`sdk/conformance` terhadap agent asli.

| Folder | Untuk | Catatan |
|---|---|---|
| [`python`](python) | Kiosk Cashless, layanan Python | Referensi perilaku |
| [`js`](js) | Node.js, TypeScript, Angular, React/Vue, browser | Browser lapor lewat **relay** di backend |
| [`go`](go) | Layanan Go | Goroutine latar belakang |
| [`php`](php) | Laravel, PHP-FPM | Kirim saat request selesai + cron tiap menit |
| [`rust`](rust) | Layanan Rust | Thread latar belakang, tanpa async runtime |

Java/Kotlin (Android), C#/.NET, dan Dart/Flutter belum dibuat.

## Konfigurasi yang sama untuk semua bahasa

```bash
SENTINEL_AGENT_URL=http://<ip-tailscale-server-lokasi>:8787
SENTINEL_DEVICE_ID=BAD-WEBADM-01   # unik per instance
SENTINEL_GATE=WEBADM               # label aplikasi (A–Z, 0–9, ≤ 16)
SENTINEL_KIND=web                  # web | server | desktop | mobile | service
SENTINEL_SITE_KEY=...              # hanya untuk daftar pertama; simpan sebagai secret
```

Setelah terdaftar, token disimpan di file (`.sentinel-token`, mode 600) dan
site key tidak dipakai lagi. Jangan commit site key atau token, dan jangan
kirim lewat grup chat.

## Uji kesesuaian

```bash
node sdk/conformance/run.mjs            # semua SDK
node sdk/conformance/run.mjs php rust   # sebagian
```

Runner membangun agent demo (port 18797, terpisah dari agent kantor),
menjalankan driver tiap SDK, lalu memeriksa hasilnya lewat API baca.
