# Changelog

Format: satu bagian per tag rilis. Bagian **Perlu tindakan** berisi hal yang
harus dilakukan operator saat upgrade (restart, ubah config, migrasi).
Release notes di GitHub diambil otomatis dari bagian tag yang bersangkutan
(`.github/workflows/release.yml`).

## [v1.0.0] - belum dirilis

Tampilan baru mengikuti identitas Parkways, plus usulan dari integrasi kiosk
Tongbao (MQTT dan TCP). Nomor versi 1.0.0 menandai versi rilis
resmi pertama untuk lokasi.

### Tampilan
- Logo dan warna Parkways: logo "P" oranye dengan tulisan **parkways** navy
  di header dan form login (seperti dashboard offstreet.parkways.id). Di
  bawahnya nama produk **Sentinel Gateout Cashless** tampil seperti sedang
  diketik (diam bila sistem meminta animasi dikurangi). Tombol utama biru solid, latar terang dengan kartu
  putih; mode gelap ikut bernuansa navy. Ikon tab browser memakai logo yang
  sama (`static/logo.png`, `favicon.svg` dihapus).
- Form login menampilkan **Versi** agent yang sedang berjalan (dari
  `/v1/health`, jadi selalu sama dengan program yang terpasang) dan
  "© 2026 Parkways Dashboard. All rights reserved."
- Dashboard menyebut perangkat gate sebagai **Cashless**, bukan "kiosk"
  (misalnya "Antrean di Cashless", "Terjadi di Cashless").
- Tautan kembali mengikuti asal halaman: daftar event satu masalah punya
  "← BAD · 1" ke gate-nya, dan detail gate yang dibuka dari halaman Event
  punya "← Event" yang kembali ke daftar dengan filter yang sama.
- Filter halaman Event: kolom ketik Lokasi dan Device ID diganti dropdown
  **Lokasi** dan **Gate** berisi gate yang dikenal agent (contoh
  "BAD · 1 (BBD-1-1)"). Memilih lokasi menyaring daftar gate; dropdown
  Lokasi disembunyikan bila agent hanya punya satu lokasi. Link lama dengan
  `?device_id=` / `?location=` tetap berlaku.
- Rentang waktu mengikuti penyimpanan data. Dengan reset harian
  (`daily_reset_at`), pilihan waktu hanya **1 jam** dan **Hari ini (sejak
  02.00)**; 24 jam / 7 hari / 30 hari dihapus karena isinya sama saja. Label
  "24 jam" di detail gate dan kartu Ringkasan menjadi **hari ini**. Tanpa
  reset harian, rentang yang melebihi `retention.days` tidak ditawarkan.
  Link lama `range=7d`/`30d` jatuh ke pilihan bawaan. `/v1/auth/me` dan
  respons login kini membawa `retention` (`days`, `daily_reset_at`).
- Dashboard lebih ramah untuk teknisi lapangan:
  - Gate yang belum pernah melapor memberi langkah yang jelas (cek Agent URL
    dan Kunci lokasi di Pengaturan Sentinel), bukan nama variabel lama.
    Begitu juga saat belum ada gate sama sekali.
  - Grafik error per jam dimulai dari jam reset harian; jam sebelum reset
    yang pasti kosong tidak ditampilkan.
  - Nama gate yang sama dengan kodenya (misalnya "1") tidak ditulis dua kali.
  - Saran "Event paling berisik" berbicara ke pembaca (laporkan ke developer
    aplikasi Cashless), tanpa menyebut file dokumentasi.
  - Kolom Kode error lebih pendek dan tidak terpotong.
  - Filter lokasi di Ringkasan disembunyikan bila server hanya punya satu
    lokasi.
  - Detail gate tidak lagi menampilkan baris "—" untuk data yang memang tidak
    dikirim gate itu (koneksi hardware, versi SDK, uptime, dll.).
  - Subjudul detail gate cukup "Device ID …", tanpa istilah devices.yaml.
  - Istilah "agent" diganti "server"/"server Sentinel" di tampilan.
- Tata letak ala issue tracker (seperti Sentry), tetap dengan warna Parkways:
  - Header gelap navy; tab aktif ditandai garis oranye.
  - Ringkasan berbentuk daftar: satu baris per gate dengan garis warna status
    di kiri, **grafik error 24 jam** per gate, kolom Error 1 jam / 24 jam dan
    Terakhir terlihat. Insiden aktif memakai susunan yang sama.
  - Kotak Total / Bermasalah / Perhatian / Normal bisa diklik untuk menyaring
    gate menurut status.
  - Detail gate dua kolom: grafik, insiden, kode error, riwayat dan timeline
    di kiri; panel **Detail gate** dan **Kode error teratas** (bagian tiap
    kode dari semua error hari itu) di kanan. Angka utama pindah ke samping
    judul.
  - Halaman Event: filter waktu/lokasi/gate/severity menyatu dalam satu
    bilah, kolom cari berikon kaca pembesar, setiap baris bergaris warna
    severity, dan detail event tampil sebagai label kunci/nilai.
  - `/v1/fleet` kini membawa `hourly_24h` (jumlah error per jam per gate,
    24 jam, yang lama dulu) dan `hourly_start`.

### Agent
- Perbaikan: gate yang tidak mengirim heartbeat dan terus mengulang event
  yang sama tidak lagi tampil Terlambat lalu Mati setiap jam. Event ulangan
  yang tidak disimpan (lewat batas `squelch_per_hour`) kini tetap dihitung
  sebagai tanda kiosk hidup.
- Event baru di `registry.yaml`, sehingga kodenya sama di semua lokasi
  (sebelumnya event ini diberi nomor sendiri oleh tiap agent):

  | Event | Kode | Severity |
  |---|---|---|
  | `READER_RECOVERED` | READER-005 | INFO |
  | `LPR_RECOVERED` | LPR-003 | INFO |
  | `CCTV_RECOVERED` | CCTV-002 | INFO |
  | `MQTT_RECOVERED` | MQTT-004 | INFO |
  | `GATEWAY_SILENT` | MQTT-005 | HIGH |
  | `SERVER_RECOVERED` | API-004 | INFO |
  | `PCLESS_RECOVERED` | DEVICE-004 | INFO |
  | `CLOCK_SKEW` | SYS-002 | LOW |

  Event pulih berseverity INFO: tercatat di riwayat, tidak pernah
  mewarnai gate atau membuka insiden.
- Heartbeat membawa `transport` (`mqtt`/`tcp`). Kartu gate menampilkan
  "Tongbao · MQTT" / "Tongbao · TCP", halaman detail punya baris
  **Koneksi hardware**. Nilai selain kata pendek diabaikan; heartbeat tanpa
  field ini mempertahankan nilai terakhir. Kolom database baru ditambahkan
  otomatis saat agent start (diuji pada salinan database BBD).
- Label bahasa Indonesia untuk event baru di dashboard dan Telegram.
- Tes baru memastikan setiap event di `registry.yaml` punya label di
  dashboard dan Telegram, dan konstanta di SDK Python.

### SDK Python (0.4.0)
- Konstanta untuk event baru di `parkways_sentinel.events`;
  `GATEWAY_SILENT` masuk `HIGH_PRIORITY`.
- `SentinelClient(transport="mqtt"|"tcp")` mengirim `transport` di setiap
  heartbeat. Kiosk yang sudah menambahkannya lewat subclass tetap jalan;
  subclass boleh dihapus saat SDK vendor diperbarui.

### Pemasangan
- `deploy/setup-lokasi.sh`: folder bawaan `~/sentinel`; pemasangan lama
  (mis. `~/sentinel-local`) dipakai terus. Penjaga IP `sentinel-ipwatch`
  menyalakan ulang Sentinel kalau IP Tailscale berubah.
- `deploy/setup-lokasi.bat` + `setup-lokasi.ps1`: pemasangan di server
  Windows (folder bawaan `D:\ParkwaysSentinel`, task terjadwal SYSTEM).

### Penyimpanan log 30 hari
- Log disimpan **30 hari**, tidak lagi dihapus setiap jam 02.00.
  `config.example.yaml` kini `daily_reset_at: ""`, `days: 30`,
  `max_db_mb: 1024`. Dashboard otomatis kembali ke rentang 1 jam / 24 jam /
  7 hari / 30 hari, dan Ringkasan menghitung 24 jam terakhir.
- `setup-lokasi.sh` / `.ps1` menulis retensi itu setiap dijalankan, jadi
  lokasi lama ikut pindah ke 30 hari saat setup diulang. Ubah lewat
  `SENTINEL_RETENTION_DAYS` dan `SENTINEL_MAX_DB_MB`.
- Agent menulis `retention: events are kept 30 days (database capped at
  1024 MB)` saat start. Mode hanya-hari-berjalan tetap ada lewat
  `daily_reset_at: "02:00"`.

### Aplikasi (web, server, desktop, mobile)
- Perangkat punya **jenis** (`kind`): `kiosk` (bawaan), `web`, `server`,
  `desktop`, `mobile`, `service`. Diisi lewat `kind:` di `devices.yaml`,
  `kind` pada `/v1/enroll`, atau heartbeat (untuk perangkat yang mendaftar
  sendiri). CLI: `sentinel-agent device add -kind web …`. Kolom `kind`
  ditambahkan otomatis ke database lama.
- Dashboard: perangkat bukan kiosk tampil di bagian **Aplikasi** terpisah
  dengan label jenisnya. Kartu Total menyebut "X gate · Y aplikasi". Detail
  menulis "Detail aplikasi" dan "Antrean di aplikasi".
- `docs/protocol-v1.md` punya bagian **SDK requirements**: perilaku wajib yang
  sama untuk semua bahasa (outbox, batch, retry, penggabungan error berulang,
  `SENTINEL_GAP`, heartbeat, variabel `SENTINEL_*`).

### SDK baru (0.5.0)
- `sdk/js` (`@parkways/sentinel`): Node.js/TypeScript, relay untuk backend
  web (browser tidak memegang token), reporter browser, dan adaptor Angular.
- `sdk/go`, `sdk/php` (Laravel / PHP-FPM, plus `bin/sentinel-cron`),
  `sdk/rust`.
- SDK Python 0.5.0: parameter `kind`.
- `sdk/conformance/run.mjs` menguji setiap SDK terhadap agent asli (enroll,
  event, penggabungan, putus-sambung + `SENTINEL_GAP`, outbox persisten,
  token salah). Kelima SDK lulus.

### Perlu tindakan
- Lokasi yang sudah terpasang: jalankan ulang `setup-lokasi.sh` (atau
  kosongkan `daily_reset_at` dan isi `days: 30`, `max_db_mb: 1024` di
  `config.yaml`), lalu restart. Data hari ini tidak hilang; mulai saat itu
  data menumpuk sampai 30 hari.
- Build dengan nomor versinya: `deploy/build.sh v1.0.0`. Nomor ini yang
  tampil di form login (build tanpa nomor menampilkan kode commit).
- Ganti `registry.yaml` bersama binary (setup-lokasi melakukannya
  otomatis, yang lama disimpan sebagai `registry.yaml.bak`).
- Lokasi yang sudah pernah menerima event-event di atas sebelum upgrade:
  nomor yang dulu dibuat agent diganti nomor registry. Riwayat lama tetap
  memakai kode lama.

## [v0.6.0] - belum dirilis

Hasil memantau kiosk nyata 24 jam di PC uji: 91 % event adalah `LOG_*`
(satu server yang tidak terjangkau = ±970 baris/hari, gate merah terus).
Rilis ini membuat agent tetap tenang dan ringan saat kiosk berisik, dan
mengganti "satu pesan Telegram per event" dengan "satu pesan per insiden".

### Agent
- **Pagar catch-all**: event `LOG_*` level ERROR/CRITICAL kini maksimal
  MEDIUM (kuning), WARNING tetap LOW. Log aplikasi tidak pernah membuat
  gate merah; yang merah hanya event terstruktur.
- **Squelch** (`ingest.squelch_per_hour`, default 20): event bernama sama
  dari satu kiosk setelah 20× dalam satu jam tidak disimpan satu per satu,
  melainkan diringkas menjadi satu event "Berulang N× lagi…" di akhir jam
  (`context.squelched_count`). Kiosk tetap mendapat 200 sehingga outbox
  SDK kosong. Kerja agent per event tetap konstan; memori dibatasi jumlah
  pasangan kiosk+event per jam.
- **Insiden** (`incident.gap_minutes`, default 10): event MEDIUM+ yang
  beruntun pada satu gate, dan status DOWN, dikelompokkan menjadi satu
  insiden (tabel `incidents`: mulai, terakhir, jumlah, komposisi event,
  severity terburuk). Selesai otomatis setelah gate online dan tenang
  selama `gap_minutes`. `/v1/fleet` membawa `incidents` (aktif),
  `/v1/devices/{id}` membawa 20 insiden terakhir.
- **Telegram per insiden**: satu pesan saat insiden dibuka
  ("🔴 PCC G01 Gate Utara — INSIDEN #12 · mulai 14:05 · 3 event · Pembaca
  kartu tidak siap ×2 …"), **diedit** (bukan dikirim ulang) paling cepat
  tiap 5 menit saat bertambah, dan diedit terakhir kali menjadi
  "🟢 … SELESAI · 35 mnt · 12 event". Pesan MATI/online terpisah tidak
  dikirim lagi; event UNMAPPED dan antrean outbox tetap seperti semula.
  Nomor pesan disimpan di DB sehingga restart agent melanjutkan edit pesan
  yang sama. `incident.disabled: true` mengembalikan perilaku lama.

### Dashboard
- Panel **Insiden aktif** di atas daftar gate (gate, nama, sejak, lama,
  jumlah, komposisi), tabel **Insiden** di halaman gate.
- Peringatan **event paling berisik** di halaman gate bila satu nama event
  ≥100× dan ≥50 % dari semua event 24 jam, dengan saran untuk developer.
- Nama manusia untuk event, kode pendek (`APP-010`), kolom "Komponen";
  tombol "Salin untuk debugging" bekerja di HTTP biasa.

### Dokumen
- `docs/prompt-integrasi-gateout.md`: tahap 2 (server tidak terjangkau =
  satu event transisi), bagian per platform (Linux / Windows / Tongbao).
- `docs/deploy-server-lokasi.md`: rute Telegram per lokasi, catatan
  dashboard pusat.

### Penghapusan harian
- `retention.daily_reset_at: "02:00"` (jam server; `retention.timezone` opsional): tiap hari
  pada jam itu event, insiden, dan riwayat status sebelum jam itu dihapus
  lalu DB dipadatkan (VACUUM). Kiosk terdaftar, state device, user, dan kode
  error tetap. Agent yang mati saat jam reset mengejar saat start. Kosong =
  mati (berlaku `days`).

### Keputusan
- Data hanya untuk hari operasional berjalan (reset 02:00).
- Telegram **tidak dipakai** di rollout (rawan; dashboard Sentinel sudah
  cukup). Alerter tetap ada tetapi nonaktif selama token/rute kosong.

### Perlu tindakan
- Restart agent; tabel `incidents` dibuat otomatis. Tidak ada perubahan
  config wajib (nilai default aktif). Kiosk tidak perlu diubah.

## [v0.5.0] - belum dirilis

Model deployment baru: **satu agent per lokasi** di server lokal (PCC 2
gate, PJT 4 gate, …), kiosk mendaftar sendiri dengan kunci lokasi, dan nama
gate diatur dari aplikasi gateout. Agent pusat di VPS dengan `devices.yaml`
tetap didukung.

### Agent
- `site:` di config.yaml (`code`, `name`, `enroll_key` / env
  `SENTINEL_SITE_KEY`). `POST /v1/enroll`: kiosk mengirim kunci lokasi +
  `device_id`/`gate`/`pos`/`gate_name`/`platform` dan menerima token
  miliknya sendiri (hanya hash SHA-256 yang disimpan, tabel `devices`).
  Enroll ulang merotasi token; entri `devices.yaml` tidak bisa diambil alih
  (409); kunci salah dibatasi per IP (429). `location` selalu `site.code`.
- Heartbeat membawa `gate_name`, `gate`, `pos`: nama gate tampil di kartu,
  device hasil enroll bisa pindah gate dari pengaturan aplikasi tanpa
  restart agent.
- `/v1/fleet` menambah `site` dan `agent` (versi, alamat, IP Tailscale,
  ukuran DB, batas, sisa disk); tiap device membawa `name` dan `enrolled`.
- `retention.max_db_mb` (default 500): di atas batas ini event tertua
  dibuang lebih awal dari `days`, dicatat di log. `devices.yaml` opsional
  bila enrollment aktif.
- CLI: `device list` menampilkan device enroll, `device revoke -id`,
  `backup -out FILE` (`VACUUM INTO`, tanpa sqlite3).

### Dashboard
- Baris lokasi di bawah judul: `PCC · Plaza Central City · agent
  100.x.y.z:8787 · vX · pendaftaran kiosk aktif`; judul tab memakai kode lokasi.
- Nama gate di kartu dan judul halaman gate; pencarian juga mencocokkan
  nama dan alamat. Halaman gate menyebut asal token (enroll / devices.yaml).
- Peringatan kuning saat DB >80 % batas atau sisa disk <1 GB.

### SDK Python (0.3.0)
- `enroll(base_url, site_key, device_id, gate, pos=, gate_name=,
  platform=, app_version=)` → dict dengan `token`; `EnrollError(status)`.
- `gate=`, `gate_name=`, `pos=` di konstruktor, ikut setiap heartbeat.

### Dokumen
- `docs/deploy-server-lokasi.md` (runbook per lokasi, beban, backup),
  `docs/prompt-integrasi-gateout.md` (prompt untuk repo aplikasi gateout),
  protocol-v1 §Enrollment, integrasi-kiosk §2 alur enroll.

### Perlu tindakan
- Restart agent; migrasi otomatis (kolom `device_state.name`, tabel
  `devices`). Tanpa `site:` perilaku sama seperti 0.4.
- Server lokasi baru: isi `site.code/name`, set `SENTINEL_SITE_KEY`, lalu
  kiosk diisi `SENTINEL_SITE_KEY` + `SENTINEL_GATE(_NAME)` (SDK 0.3).

## [v0.4.0] - belum dirilis

Hasil uji end-to-end pertama dengan kiosk nyata (`pw-offstreet-cashless-v3`
v3.38.0b2) di PC lokal, 2026-11-12: jalur SDK → agent → dashboard terbukti,
yang dibenahi adalah kualitas sinyal dan keterbacaan.

### Agent
- Event `LOG_*` (catch-all dari logging handler kiosk) level WARNING
  diturunkan ke LOW: tidak mewarnai gate. ERROR tetap HIGH.
- Field `stack` pada event (traceback tanpa nilai variabel, maks 16 KiB),
  tersimpan dan tampil di detail event.
- `status_history`: perubahan ONLINE/STALE/DOWN dicatat tiap 30 detik;
  `status_since` di `/v1/fleet`, `status_history` di `/v1/devices/{id}`.
- Heartbeat membawa `platform` (`tongbao`/`windows`/`linux`).
- Registry: `PAYMENT_REJECTED` dan `INSUFFICIENT_BALANCE` → LOW; event baru
  `APP_EXCEPTION` (APP-003, HIGH), `QRIS_NOT_CONFIGURED` (PAY-004, LOW),
  `LPR_NO_FEED` (LPR-002, LOW), `MQTT_DISABLED` (MQTT-003, INFO),
  `GATE_OPEN_FAILED` (DEVICE-002, HIGH), `PCLESS_DISCONNECTED` (DEVICE-003, HIGH).
- Event yang pernah dipelajari agent dan kini bentrok dengan registry.yaml
  baru dipindah ke nomor berikutnya saat start (dicatat di log), sehingga
  satu kode tidak pernah dipakai dua nama.

### Dashboard
- Detail event dibaca sebagai label/nilai (Pesan, Terjadi di kiosk, Diterima
  agent, Device, Versi, Endpoint…), konteks, dan stack trace.
- Tombol **"Salin untuk debugging"**: ringkasan Markdown (gate, waktu, versi,
  pesan, konteks, stack, link timeline) untuk ditempel ke chat/issue/AI.
- Kartu gate: platform, **"Mati sejak HH.MM · lama"** saat STALE/DOWN.
- Halaman gate: status "sejak", Platform, tabel **Riwayat status**.

### SDK Python (0.3.0)
- `client.exception(exc=None, event=None, ...)`: kirim exception + traceback
  (frame saja, maks 30, tanpa variabel lokal). `error(..., stack=...)`.
- `platform=` di konstruktor; default dari OS, Tongbao mengirim `"tongbao"`.
- Pesan `SENTINEL_GAP` kini menghitung event yang tertahan dengan benar
  (sebelumnya selalu "0 event(s) waiting").

### Perlu tindakan
- Restart agent setelah upgrade; skema DB dimigrasi otomatis (kolom
  `events.stack`, `device_state.platform`, tabel `status_history`).
- Kiosk: vendor ulang SDK 0.3 dan ikuti `docs/integrasi-kiosk.md` §4b.

## [v0.3.0] - 2026-11-12

Rilis pertama yang diberi tag. Isinya seluruh pekerjaan MVP + hardening
sampai commit `3dbf3c3`, ditambah CI. Tidak ada perubahan perilaku agent
dibanding build `sentinel-agent-3dbf3c3-*`.

### Agent
- Heartbeat dan status gate ONLINE / STALE / DOWN / NEVER, endpoint
  `/v1/fleet`, batch ingest `/v1/events/batch`.
- Dashboard NOC tertanam (tema Nocturne, header nav, kartu event di HP),
  login `users.yaml` (bcrypt) + cookie HMAC; token device hanya untuk menulis.
- Alert Telegram: gate mati/pulih, event HIGH, grace period, cooldown,
  rute per severity, `thread_id` untuk forum topic, `retry_after` pada 429,
  pacing per chat, antrean pesan tersimpan di DB (tahan restart).
- Skala: idempotency dan fleet tetap memakai index pada jutaan event
  (`TestQueryPlansStayIndexed`), retensi dan purge berbatch, WAL.
- Normalisasi severity, kategori tak dikenal → APP dengan `category_hint`,
  alokasi kode stabil lintas restart, nomor ≥900 dicadangkan.
- Dead-man's switch `monitor.ping_url` / `SENTINEL_PING_URL`.
- CLI: `device add|list`, `user add|list`, `alert test`, `version`.

### SDK Python (0.2.0)
- Outbox memori/SQLite, backoff, batch, coalescing, `beat()` heartbeat
  watchdog, `SENTINEL_GAP` (SYS-901) saat outbox terputus.
- `on_send_error` kini benar-benar dipanggil (termasuk 401).
- Mendukung Python 3.6 sampai 3.12 (kiosk ARM memakai 3.6.9).

### Proses
- GitHub Actions: vet + race test, Python 3.6/3.10/3.12, cross-compile
  linux/amd64 · linux/armv7 · windows/amd64, E2E Playwright, pemeriksaan
  tidak ada file config/DB yang ter-commit.
- Workflow rilis: tag `v*` → build semua target + `SHA256SUMS` → GitHub Release.

### Perlu tindakan
- Tidak ada. Deploy pertama ke VPS ikuti `docs/deploy-vps.md`.
- Mulai rilis ini, deploy hanya dari artefak GitHub Release, bukan dari
  `dist/` lokal.
