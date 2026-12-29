# @parkways/sentinel — SDK JavaScript/TypeScript

Kirim error dari aplikasi **Node.js** (Express, NestJS, Fastify, worker),
**web** (React, Vue, Angular, JS biasa), dan **Angular** ke Parkways
Sentinel. Aplikasi tampil di dashboard pada bagian **Aplikasi**.

Perilakunya sama dengan SDK lain (lihat `docs/protocol-v1.md`, bagian *SDK
requirements*):

- Pemanggilan tidak pernah memperlambat atau membuat aplikasi crash.
- Event menunggu di outbox saat Sentinel tidak terjangkau.
- Pengulangan event digabung.
- Heartbeat dikirim setiap menit.

Node ≥ 18, tanpa dependensi.

## Pasang

Pemasangan langsung dari repo ini, tanpa registry npm:

```bash
# di repo parkways-sentinel-agent
cd sdk/js && npm pack            # → parkways-sentinel-0.5.0.tgz
# di proyek aplikasi (salin .tgz-nya ke sana)
npm install ./parkways-sentinel-0.5.0.tgz
```

Folder `dist/` sudah ikut di-commit, jadi tidak perlu build saat dipasang.

## Server / backend Node

Isi environment aplikasi:

```bash
SENTINEL_AGENT_URL=http://100.80.1.5:8787   # server Sentinel lokasi (Tailscale/LAN)
SENTINEL_DEVICE_ID=BAD-PAYAPI-01            # unik per instance
SENTINEL_GATE=PAYAPI                        # label aplikasi: huruf besar/angka, ≤ 16
SENTINEL_KIND=server                        # web | server | desktop | mobile | service
SENTINEL_SITE_KEY=...                       # hanya untuk daftar pertama kali; simpan sebagai secret
```

```js
import { connect } from "@parkways/sentinel";

// Mendaftar sekali dengan site key, lalu token disimpan di .sentinel-token.
const sentinel = await connect({ appVersion: "2.4.0", autoBeat: true, outboxPath: ".sentinel-outbox.json" });
sentinel.captureUncaught(); // crash → APP_CRASHED (terkirim saat start berikutnya)

sentinel.error("PAYMENT_TIMEOUT", { message: "bank tidak menjawab 30 detik", severity: "HIGH", context: { order: 1234 } });
sentinel.apiError("/bank/charge", 502, 812);
try { await chargeCard(); } catch (e) { sentinel.exception(e); }

process.on("SIGTERM", async () => { await sentinel.close(); process.exit(0); });
```

- **`autoBeat: true`**: heartbeat dikirim otomatis, cocok untuk server tanpa main
  loop. Aplikasi yang punya loop sendiri sebaiknya memanggil `sentinel.beat()` di
  loop itu, supaya aplikasi yang macet terlihat sebagai *Terlambat/Mati*.
- **`outboxPath`**: event yang belum terkirim tetap tersimpan meski aplikasi restart.
- **Jangan** memasukkan password, nomor kartu, atau token ke `message`/`context`.

## Web (browser) lewat backend

Browser **tidak boleh** memegang token Sentinel, dan Sentinel hanya ada di
Tailscale/LAN. Karena itu browser mengirim ke backend aplikasi Anda sendiri,
lalu backend meneruskannya ke Sentinel.

Backend (Express/NestJS):

```js
import express from "express";
import { connect, createRelay } from "@parkways/sentinel";

const sentinel = await connect({ autoBeat: true });
const app = express();
app.post("/api/sentinel", express.json({ limit: "64kb" }), createRelay(sentinel, {
  allow: (req) => Boolean(req.session?.user), // opsional: hanya pengguna yang login
}));
```

Relay memeriksa semua data dari browser. Setiap IP dibatasi 30 event per
menit, severity paling tinggi HIGH, teks dipotong, dan query string pada URL
dibuang.

Frontend (JS biasa, React, Vue):

```js
import { initSentinel } from "@parkways/sentinel/browser";
export const sentinel = initSentinel({ endpoint: "/api/sentinel", appVersion: "1.4.0" });
// error yang tidak tertangkap dan unhandled rejection terkirim otomatis
sentinel.report("CHECKOUT_FAILED", { message: "tombol bayar gagal", severity: "HIGH" });
sentinel.httpError("/api/orders", 500, 320);
```

## Angular

```ts
// app.config.ts
import { ErrorHandler } from "@angular/core";
import { provideHttpClient, withInterceptors, HttpInterceptorFn } from "@angular/common/http";
import { tap } from "rxjs";
import { initSentinel } from "@parkways/sentinel/browser";
import { SentinelErrorHandler, reportHttpError } from "@parkways/sentinel/angular";

export const sentinel = initSentinel({ endpoint: "/api/sentinel", appVersion: "1.4.0" });

const sentinelHttp: HttpInterceptorFn = (req, next) => {
  const t = performance.now();
  return next(req).pipe(tap({ error: (e) => reportHttpError(sentinel, e, performance.now() - t) }));
};

export const appConfig = {
  providers: [
    { provide: ErrorHandler, useValue: new SentinelErrorHandler(sentinel) },
    provideHttpClient(withInterceptors([sentinelHttp])),
  ],
};
```

## Uji

```bash
cd sdk/js && npm install && npm test        # unit test
node sdk/conformance/run.mjs js             # uji kesesuaian terhadap agent asli
```
