# SDK PHP — Parkways Sentinel

Kirim error dari aplikasi PHP (Laravel, CodeIgniter, PHP biasa) ke Parkways
Sentinel. Aplikasi tampil di dashboard pada bagian **Aplikasi**. Butuh
PHP ≥ 7.4 dan ext-json; ext-curl dipakai bila ada.

## Cara kerja di PHP

PHP-FPM menjalankan satu proses pendek per request, jadi SDK ini diatur seperti
berikut:

- `error()`, `exception()`, dan `apiError()` hanya menampung event di memori.
  Request tidak melambat.
- Setelah request selesai (shutdown function), event masuk ke **satu file
  outbox bersama** yang dikunci `flock`. Satu proses mengirimnya ke Sentinel
  dengan timeout pendek (2 detik).
- Kalau Sentinel tidak terjangkau, event tetap tersimpan di file itu dan
  dikirim ulang dengan jeda 1 sampai 60 detik. Setelah tersambung lagi, SDK
  mengirim event `SENTINEL_GAP`.
- Error yang sama dalam 60 detik digabung, termasuk yang datang dari request
  berbeda.
- **Cron setiap menit** (`bin/sentinel-cron`) mengirim heartbeat dan sisa
  antrean. Tanpa cron, situs yang sepi akan tampak *Mati* di dashboard.

## Pasang

Composer (dari repo ini, tanpa Packagist), di `composer.json` aplikasi:

```json
"repositories": [{ "type": "path", "url": "/path/ke/parkways-sentinel-agent/sdk/php" }],
"require": { "parkways/sentinel": "*" }
```

Tanpa Composer: salin folder `sdk/php`, lalu `require 'sdk/php/src/autoload.php';`.

## Environment

```bash
SENTINEL_AGENT_URL=http://100.80.1.5:8787     # server Sentinel lokasi (Tailscale/LAN)
SENTINEL_DEVICE_ID=BAD-WEBADM-01              # unik per server aplikasi
SENTINEL_GATE=WEBADM                          # label aplikasi: huruf besar/angka, ≤ 16
SENTINEL_KIND=web                             # web | server | desktop | mobile | service
SENTINEL_OUTBOX=/var/www/app/storage/sentinel-outbox.json   # dipakai web DAN cron
SENTINEL_SITE_KEY=...                         # hanya untuk daftar pertama kali; simpan sebagai secret
```

`SENTINEL_OUTBOX` wajib diisi kalau PHP-FPM memakai `/tmp` privat (systemd
PrivateTmp). Kalau tidak, web dan cron masing-masing memakai file yang berbeda.

## PHP biasa

```php
use Parkways\Sentinel\Sentinel;

// Daftar sekali dengan site key; token disimpan di .sentinel-token (di luar folder publik!)
$sentinel = Sentinel::connect(['app_version' => '2.4.0'], __DIR__ . '/../storage/.sentinel-token');
$sentinel->captureUncaught(); // exception tak tertangkap & fatal error → APP_CRASHED

$sentinel->error('PAYMENT_TIMEOUT', ['message' => 'bank tidak menjawab 30 detik', 'severity' => 'HIGH', 'context' => ['order' => 1234]]);
$sentinel->apiError('/bank/charge', 502, 812);
try { charge(); } catch (Throwable $e) { $sentinel->exception($e); }
```

## Laravel

```php
// app/Providers/AppServiceProvider.php
use Parkways\Sentinel\{Client, Sentinel};

public function register(): void
{
    $this->app->singleton(Client::class, fn () =>
        Sentinel::connect(['app_version' => config('app.version')], storage_path('app/.sentinel-token')));
}

// bootstrap/app.php (Laravel 11+)
->withExceptions(function (Illuminate\Foundation\Configuration\Exceptions $e) {
    $e->report(function (Throwable $t) {
        try { app(Parkways\Sentinel\Client::class)->exception($t); } catch (Throwable) {}
    });
})

// routes/console.php — heartbeat & sisa antrean setiap menit
Schedule::exec('php ' . base_path('vendor/bin/sentinel-cron'))->everyMinute();
```

Pada Laravel 10 ke bawah, isi `report()` di `app/Exceptions/Handler.php`
dengan cara yang sama.

**Jangan** memasukkan password, nomor kartu, atau token ke `message`/`context`.

## Uji

```bash
php sdk/php/tests/run.php                # unit test (fake agent)
node sdk/conformance/run.mjs php         # terhadap agent asli
```
