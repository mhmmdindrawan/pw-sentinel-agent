# SDK Go — Parkways Sentinel

Kirim error dari layanan Go ke Parkways Sentinel. Layanan ini tampil di
dashboard pada bagian **Aplikasi**. Hanya memakai standard library, Go ≥ 1.18.

Perilakunya sama dengan SDK lain (`docs/protocol-v1.md`, *SDK requirements*):

- Pemanggilan tidak pernah memblokir atau panic.
- Event menunggu di outbox saat Sentinel tidak terjangkau.
- Pengulangan event digabung.
- Heartbeat dikirim setiap menit.

## Pasang

```bash
go get github.com/mhmmdindrawan/pw-sentinel-agent/sdk/go@latest
```

## Pakai

Environment:

```bash
SENTINEL_AGENT_URL=http://100.80.1.5:8787   # server Sentinel lokasi (Tailscale/LAN)
SENTINEL_DEVICE_ID=BAD-PAYAPI-01            # unik per instance
SENTINEL_GATE=PAYAPI                        # label aplikasi: huruf besar/angka, ≤ 16
SENTINEL_KIND=server                        # web | server | desktop | mobile | service
SENTINEL_SITE_KEY=...                       # hanya untuk daftar pertama kali; simpan sebagai secret
```

```go
import sentinel "github.com/mhmmdindrawan/pw-sentinel-agent/sdk/go"

func main() {
	// Daftar sekali dengan site key; token disimpan di .sentinel-token.
	s, err := sentinel.Connect(context.Background(), sentinel.Options{
		AppVersion: "2.4.0", AutoBeat: true, OutboxPath: ".sentinel-outbox.json",
	}, ".sentinel-token")
	if err != nil {
		log.Printf("sentinel off: %v", err) // s nil: semua method jadi no-op, aplikasi tetap jalan
	}
	defer s.Close(2 * time.Second)
	defer s.Recover() // panic → APP_CRASHED, lalu tetap panic seperti biasa

	s.Error("PAYMENT_TIMEOUT", sentinel.Fields{Message: "bank tidak menjawab 30 detik", Severity: sentinel.High,
		Context: map[string]any{"order": 1234}})
	s.APIError("/bank/charge", 502, 812*time.Millisecond, sentinel.Fields{})
	if err := charge(); err != nil {
		s.Exception(err, sentinel.Fields{})
	}
}
```

- **`AutoBeat: true`**: heartbeat dikirim otomatis, cocok untuk server. Program
  yang punya loop sendiri sebaiknya memanggil `s.Beat()` di loop itu.
- **`OutboxPath`**: event yang belum terkirim tetap tersimpan meski layanan restart.
- **Jangan** memasukkan password, nomor kartu, atau token ke `Message`/`Context`.

## Uji

```bash
cd sdk/go && go test -race ./...
node sdk/conformance/run.mjs go      # terhadap agent asli
```
