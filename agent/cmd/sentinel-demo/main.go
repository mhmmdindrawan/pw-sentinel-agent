// Command sentinel-demo builds a self-contained demo/test installation:
// config, devices, a dashboard user, and a database with realistic,
// deterministic history — every gate state the dashboard can show (green,
// yellow, red, STALE, DOWN, NEVER) plus 30 days of events.
//
// It is a development tool (E2E tests, screenshots, NOC training) and is not
// part of release builds.
//
//	sentinel-demo -dir ./demo -registry agent/registry.yaml [-gates 200]
//	cd demo && ../sentinel-agent -config config.yaml
//	sentinel-demo -dir ./demo -heartbeat http://127.0.0.1:18787   # keep live gates ONLINE
//
// Dashboard login: demo / demo-password-1. Device tokens: "demo-token-<device_id>".
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"math/rand"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"parkways-sentinel/agent/internal/auth"
	"parkways-sentinel/agent/internal/model"
	"parkways-sentinel/agent/internal/registry"
	"parkways-sentinel/agent/internal/status"
	"parkways-sentinel/agent/internal/store"
)

const (
	DemoUser     = "demo"
	DemoPassword = "demo-password-1"
)

// gate describes one demo device and the state it should be in at seed time.
type gate struct {
	id, location, gate, name string
	// lastSeenAgo < 0 means NEVER; live gates get fresh heartbeats.
	lastSeenAgo time.Duration
	live        bool
	outbox      int
	recent      []string // events in the last few minutes (drive the colour)
	noisy       float64  // relative amount of 30-day history
	platform    string   // "tongbao" (MQTT + Lubuntu ARM), "windows", "linux"
	kind        string   // "" = kiosk; web/server/desktop = an application (SDK)
}

// pos and version tell kiosks (POS01, Cashless 3.1.4) from applications.
func (g gate) pos() string {
	if g.kind != "" {
		return ""
	}
	return "POS01"
}

func (g gate) version() string {
	if g.kind != "" {
		return "2.4.0"
	}
	return "3.1.4"
}

func fixture(n int) []gate {
	if n <= 8 {
		return []gate{
			{id: "STI-G01-POS01", location: "STI", gate: "G01", name: "Gate Keluar 1", live: true, noisy: 0.5},
			{id: "STI-G02-POS01", location: "STI", gate: "G02", name: "Gate Keluar 2", live: true, noisy: 2,
				recent: []string{"READER_NOT_READY", "READER_NOT_READY", "APP_EXCEPTION", "PAYMENT_TIMEOUT"}},
			{id: "STI-G03-POS01", location: "STI", gate: "G03", name: "Gate Keluar 3", live: true, outbox: 37, noisy: 1,
				recent: []string{"MQTT_DISCONNECTED"}},
			{id: "STI-G04-POS01", location: "STI", gate: "G04", name: "Gate Keluar Basement", lastSeenAgo: 25 * time.Minute, noisy: 1},
			{id: "STI-G05-POS01", location: "STI", gate: "G05", name: "Gate Motor", lastSeenAgo: 6 * time.Minute, noisy: 0.3},
			{id: "STI-G06-POS01", location: "STI", gate: "G06", name: "Gate VIP", live: true, noisy: 0.2},
			{id: "LBI-G01-POS01", location: "LBI", gate: "G01", name: "Gate Utama", live: true, noisy: 0.6},
			{id: "LBI-G02-POS01", location: "LBI", gate: "G02", name: "Gate Belakang", lastSeenAgo: -1},
			// Applications reporting through a Sentinel SDK (Aplikasi section).
			{id: "STI-WEBADM-01", location: "STI", gate: "WEBADM", name: "Dashboard Admin", kind: "web", platform: "node", live: true, noisy: 0.6},
			{id: "STI-PAYAPI-01", location: "STI", gate: "PAYAPI", name: "API Pembayaran", kind: "server", platform: "php", live: true, noisy: 1.2,
				recent: []string{"HTTP_SERVER_ERROR"}},
			{id: "STI-KASIR-01", location: "STI", gate: "KASIR", name: "Kasir Loket", kind: "desktop", platform: "windows", lastSeenAgo: 6 * time.Minute, noisy: 0.3},
		}
	}
	// Performance fixture: n gates spread over locations of 10 gates each.
	rng := rand.New(rand.NewSource(42))
	var out []gate
	for i := 0; i < n; i++ {
		loc := fmt.Sprintf("L%02d", i/10+1)
		g := gate{id: fmt.Sprintf("%s-G%02d-POS01", loc, i%10+1), location: loc, gate: fmt.Sprintf("G%02d", i%10+1),
			live: true, noisy: rng.Float64(), platform: []string{"tongbao", "windows", "linux"}[i%3]}
		switch r := rng.Float64(); {
		case r < 0.05:
			g.live, g.lastSeenAgo = false, 30*time.Minute
		case r < 0.10:
			g.recent = []string{"READER_NOT_READY"}
		case r < 0.18:
			g.recent = []string{"MQTT_DISCONNECTED"}
		}
		out = append(out, g)
	}
	return out
}

// history events and their relative frequency.
var historyEvents = []struct {
	name string
	w    int
}{
	{"READER_DISCONNECTED", 5}, {"READER_NOT_READY", 3}, {"PAYMENT_TIMEOUT", 2}, {"HTTP_TIMEOUT", 2},
	{"MQTT_DISCONNECTED", 3}, {"INSUFFICIENT_BALANCE", 4}, {"PRINT_FAILED", 1}, {"APP_STARTED", 1},
}

// appHistoryEvents is what an application (not a kiosk) reports.
var appHistoryEvents = []struct {
	name string
	w    int
}{
	{"HTTP_TIMEOUT", 4}, {"HTTP_SERVER_ERROR", 3}, {"DATABASE_ERROR", 1}, {"APP_EXCEPTION", 1}, {"APP_STARTED", 1},
}

var messages = map[string]string{
	"READER_DISCONNECTED":  "reader tidak terdeteksi di /dev/ttyUSB0",
	"READER_NOT_READY":     "reader tidak merespon status poll",
	"PAYMENT_TIMEOUT":      "debit timeout setelah 30 detik",
	"HTTP_TIMEOUT":         "POST /cashless/gateoutcashless timeout",
	"MQTT_DISCONNECTED":    "koneksi broker MQTT terputus",
	"INSUFFICIENT_BALANCE": "saldo kartu tidak cukup",
	"PRINT_FAILED":         "printer kehabisan kertas",
	"APP_STARTED":          "aplikasi dimulai",
	"APP_EXCEPTION":        "TypeError: unsupported operand type(s) for -: 'NoneType' and 'int'",
	"HTTP_SERVER_ERROR":    "GET /api/transaksi 502 Bad Gateway",
	"DATABASE_ERROR":       "koneksi ke database terputus (ECONNRESET)",
}

// stacks holds the traceback for events that carry one (frames only).
var stacks = map[string]string{
	"APP_EXCEPTION": `Traceback (most recent call last):
  File "src/controller.py", line 412, in _handle_card
    fee = self._calc_fee(ticket)
  File "src/controller.py", line 388, in _calc_fee
    duration = ticket.exit_time - ticket.entry_time
TypeError: unsupported operand type(s) for -: 'NoneType' and 'int'
`,
}

// platformFor fills in the curated fixture: STI runs Tongbao kiosks, LBI
// runs the Windows build.
func platformFor(g gate) string {
	if g.platform != "" {
		return g.platform
	}
	if g.location == "STI" {
		return "tongbao"
	}
	return "windows"
}

func main() {
	dir := flag.String("dir", "demo", "output directory")
	regPath := flag.String("registry", "registry.yaml", "path to the agent's registry.yaml")
	n := flag.Int("gates", 8, "number of gates (8 = curated fixture, more = performance fixture)")
	days := flag.Int("days", 30, "days of history")
	listen := flag.String("listen", "127.0.0.1:18787", "listen_addr written to config.yaml")
	heartbeat := flag.String("heartbeat", "", "instead of seeding: keep live gates ONLINE by heartbeating this agent URL")
	flag.Parse()

	gates := fixture(*n)
	if *heartbeat != "" {
		runHeartbeats(*heartbeat, gates)
		return
	}
	if err := seed(*dir, *regPath, *listen, gates, *days, time.Now().UTC()); err != nil {
		log.Fatal(err)
	}
	fmt.Printf("demo ready in %s (%d gates). Login: %s / %s\n", *dir, len(gates), DemoUser, DemoPassword)
}

func seed(dir, regPath, listen string, gates []gate, days int, now time.Time) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(dir, "data")); err == nil {
		return fmt.Errorf("%s already has data/; remove the directory to reseed", dir)
	}
	regRaw, err := os.ReadFile(regPath)
	if err != nil {
		return err
	}
	write := func(name, content string) error {
		return os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600)
	}
	if err := write("registry.yaml", string(regRaw)); err != nil {
		return err
	}
	if err := write("config.yaml", fmt.Sprintf(`server:
  listen_addr: %q
  session_secret: "demo-session-secret"
  public_url: "http://%s"
site:
  code: "STI"
  name: "Stasiun Tugu (demo)"
retention:
  days: 3650
`, listen, listen)); err != nil {
		return err
	}
	var devs strings.Builder
	devs.WriteString("devices:\n")
	for _, g := range gates {
		fmt.Fprintf(&devs, "  %s:\n    location: %s\n    gate: %s\n", g.id, g.location, g.gate)
		if g.kind != "" {
			fmt.Fprintf(&devs, "    kind: %s\n", g.kind)
		} else {
			devs.WriteString("    pos: POS01\n")
		}
		fmt.Fprintf(&devs, "    token: \"demo-token-%s\"\n", g.id)
	}
	if err := write("devices.yaml", devs.String()); err != nil {
		return err
	}
	if err := auth.AddUser(filepath.Join(dir, "users.yaml"), DemoUser, auth.RoleAdmin, DemoPassword); err != nil {
		return err
	}

	reg, err := registry.Load(filepath.Join(dir, "registry.yaml"))
	if err != nil {
		return err
	}
	db, err := store.Open(filepath.Join(dir, "data", "sentinel.db"))
	if err != nil {
		return err
	}
	defer db.Close()

	// Build every event first, then insert in time order so ids follow
	// received_at like they do in production.
	type ev struct {
		g    gate
		name string
		at   time.Time
	}
	rng := rand.New(rand.NewSource(7))
	var all []ev
	pick := func(g gate) string {
		list := historyEvents
		if g.kind != "" {
			list = appHistoryEvents
		}
		total := 0
		for _, w := range list {
			total += w.w
		}
		r := rng.Intn(total)
		for _, w := range list {
			if r < w.w {
				return w.name
			}
			r -= w.w
		}
		return list[0].name
	}
	for _, g := range gates {
		if g.lastSeenAgo < 0 {
			continue // NEVER: no history at all
		}
		end := now.Add(-g.lastSeenAgo)
		count := int(float64(days) * 6 * g.noisy)
		for i := 0; i < count; i++ {
			at := end.Add(-time.Duration(rng.Int63n(int64(time.Duration(days) * 24 * time.Hour))))
			if now.Sub(at) < 15*time.Minute {
				at = at.Add(-15 * time.Minute) // keep the recent window for g.recent only
			}
			all = append(all, ev{g, pick(g), at})
		}
		for i, name := range g.recent {
			all = append(all, ev{g, name, now.Add(-time.Duration(len(g.recent)-i) * time.Minute)})
		}
	}
	sort.Slice(all, func(i, j int) bool { return all[i].at.Before(all[j].at) })

	for i, e := range all {
		entry, ok := reg.Lookup(e.name)
		if !ok {
			return fmt.Errorf("event %s missing from registry", e.name)
		}
		ts := e.at.Format(time.RFC3339)
		if _, err := db.InsertEvent(model.StoredEvent{
			DeviceID: e.g.id, EventID: fmt.Sprintf("demo-%d", i), OccurredAt: ts,
			Location: e.g.location, Gate: e.g.gate, POS: e.g.pos(), Device: deviceFor(e.name),
			Category: entry.Category, ErrorCode: registry.ErrorCode(e.g.location, e.g.gate, entry),
			Event: e.name, Severity: entry.Severity, Message: messages[e.name], AppVersion: e.g.version(),
			ReceivedAt: ts, Stack: stacks[e.name],
		}); err != nil {
			return err
		}
		if err := db.TouchEventSeen(e.g.id, ts, e.g.version()); err != nil {
			return err
		}
	}

	for _, g := range gates {
		if g.lastSeenAgo < 0 {
			continue
		}
		if err := db.UpsertHeartbeat(model.DeviceState{
			DeviceID: g.id, LastHeartbeatAt: now.Add(-g.lastSeenAgo).Format(time.RFC3339),
			AppVersion: g.version(), SDKVersion: "0.3.0", UptimeS: 3600*9 + 120, OutboxPending: g.outbox,
			RemoteAddr: "100.101.0.10", Platform: platformFor(g), Name: g.name,
		}); err != nil {
			return err
		}
		// Status history as the tracker would have written it: online since
		// the morning start, then STALE/DOWN at the thresholds after the last
		// contact for gates that went quiet.
		lastSeen := now.Add(-g.lastSeenAgo)
		changes := []struct {
			status string
			at     time.Time
		}{{"DOWN", lastSeen.Add(-9 * time.Hour).Add(-20 * time.Minute)}, {"ONLINE", lastSeen.Add(-9 * time.Hour)}}
		if g.lastSeenAgo > 3*time.Minute {
			changes = append(changes, struct {
				status string
				at     time.Time
			}{"STALE", lastSeen.Add(3 * time.Minute)})
		}
		if g.lastSeenAgo > 10*time.Minute {
			changes = append(changes, struct {
				status string
				at     time.Time
			}{"DOWN", lastSeen.Add(10 * time.Minute)})
		}
		for _, c := range changes {
			if err := db.RecordStatus(g.id, c.status, c.at.Format(time.RFC3339)); err != nil {
				return err
			}
		}
		// One resolved incident from yesterday so the gate page shows history
		// (seeded first: an open incident absorbs whatever is attached next).
		if g.live && g.noisy > 0.4 {
			y := now.Add(-26 * time.Hour)
			past := "READER_DISCONNECTED"
			if g.kind != "" {
				past = "DATABASE_ERROR"
			}
			if _, _, err := db.AttachToIncident(g.id, g.location, g.gate, past, "HIGH", y); err != nil {
				return err
			}
			if _, err := db.ResolveQuietIncidents(y.Add(40*time.Minute), 10*time.Minute, nil); err != nil {
				return err
			}
		}
		// Open incidents as ingest would have: one per gate with recent
		// MEDIUM+ events, and the DOWN gate's own.
		for i, name := range g.recent {
			entry, _ := reg.Lookup(name)
			if status.SeverityRank(entry.Severity) < status.SeverityRank("MEDIUM") {
				continue
			}
			if _, _, err := db.AttachToIncident(g.id, g.location, g.gate, name, entry.Severity, now.Add(-time.Duration(len(g.recent)-i)*time.Minute)); err != nil {
				return err
			}
		}
		if g.lastSeenAgo > 10*time.Minute {
			if _, _, err := db.AttachToIncident(g.id, g.location, g.gate, model.StatusDownEvent, "HIGH", lastSeen.Add(10*time.Minute)); err != nil {
				return err
			}
		}
	}
	return nil
}

func deviceFor(event string) string {
	switch {
	case strings.HasPrefix(event, "READER"):
		return "READER01"
	case strings.HasPrefix(event, "PRINT"):
		return "PRINTER01"
	}
	return ""
}

// runHeartbeats keeps every live gate ONLINE until interrupted, so a demo or
// E2E session doesn't decay to STALE after three minutes.
func runHeartbeats(base string, gates []gate) {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	client := &http.Client{Timeout: 5 * time.Second}
	beat := func() {
		for _, g := range gates {
			if !g.live {
				continue
			}
			body, _ := json.Marshal(map[string]any{"device_id": g.id, "app_version": g.version(), "sdk_version": "0.3.0", "kind": g.kind,
				"uptime_s": 3600 * 9, "outbox_pending": g.outbox, "platform": platformFor(g)})
			req, _ := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+"/v1/heartbeat", bytes.NewReader(body))
			req.Header.Set("Authorization", "Bearer demo-token-"+g.id)
			if resp, err := client.Do(req); err == nil {
				resp.Body.Close()
			}
		}
	}
	beat()
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			beat()
		}
	}
}
