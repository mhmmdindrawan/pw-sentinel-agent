package sentinel

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeAgent records requests; mode decides the answer.
type fakeAgent struct {
	*httptest.Server
	mu   sync.Mutex
	reqs []fakeReq
	mode string
}

type fakeReq struct {
	path, auth string
	body       map[string]any
}

func newFakeAgent(t *testing.T) *fakeAgent {
	a := &fakeAgent{mode: "ok"}
	a.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		a.mu.Lock()
		a.reqs = append(a.reqs, fakeReq{r.URL.Path, r.Header.Get("Authorization"), body})
		mode := a.mode
		a.mu.Unlock()
		reply := func(code int, v any) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(code)
			_ = json.NewEncoder(w).Encode(v)
		}
		switch {
		case mode == "down":
			reply(503, map[string]string{"error": "down"})
		case mode == "bad":
			reply(400, map[string]string{"error": "bad payload"})
		case mode == "unauth":
			reply(401, map[string]string{"error": "invalid token"})
		case r.URL.Path == "/v1/enroll":
			if body["site_key"] != "site-key-0123456789abcdef" {
				reply(401, map[string]string{"error": "invalid site key"})
				return
			}
			reply(201, map[string]any{"device_id": body["device_id"], "location": "PCC", "gate": body["gate"], "kind": body["kind"], "token": "tok-" + body["device_id"].(string)})
		case r.URL.Path == "/v1/events/batch":
			evs := body["events"].([]any)
			res := make([]map[string]any, len(evs))
			for i := range evs {
				res[i] = map[string]any{"index": i, "status": "created"}
			}
			reply(200, map[string]any{"results": res})
		default:
			reply(201, map[string]string{"status": "created"})
		}
	}))
	t.Cleanup(a.Close)
	return a
}

func (a *fakeAgent) setMode(m string) { a.mu.Lock(); a.mode = m; a.mu.Unlock() }

func (a *fakeAgent) requests() []fakeReq {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]fakeReq(nil), a.reqs...)
}

func (a *fakeAgent) events() []map[string]any {
	var out []map[string]any
	for _, r := range a.requests() {
		switch r.path {
		case "/v1/events":
			out = append(out, r.body)
		case "/v1/events/batch":
			for _, e := range r.body["events"].([]any) {
				out = append(out, e.(map[string]any))
			}
		}
	}
	return out
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if cond() {
			return
		}
	}
	t.Fatal("timed out")
}

func TestEventReachesAgent(t *testing.T) {
	a := newFakeAgent(t)
	c := New(Options{BaseURL: a.URL, DeviceID: "PCC-API-01", Token: "t1", AppVersion: "2.4.0"})
	defer c.Close(time.Second)
	c.Error("PAYMENT_TIMEOUT", Fields{Message: "bank 30s", Severity: High, Context: map[string]any{"order": 12}})
	if !c.Flush(3 * time.Second) {
		t.Fatal("not delivered")
	}
	e := a.events()[0]
	if e["event"] != "PAYMENT_TIMEOUT" || e["device_id"] != "PCC-API-01" || e["app_version"] != "2.4.0" || len(e["event_id"].(string)) != 36 {
		t.Fatalf("event: %v", e)
	}
	if a.requests()[0].auth != "Bearer t1" {
		t.Fatalf("auth: %q", a.requests()[0].auth)
	}
}

func TestExceptionAndAPIError(t *testing.T) {
	a := newFakeAgent(t)
	c := New(Options{BaseURL: a.URL, DeviceID: "d", CoalesceWindow: -1})
	defer c.Close(time.Second)
	c.Exception(errors.New("boom"), Fields{})
	c.APIError("/bank", 502, 812*time.Millisecond, Fields{})
	c.APIError("/bank", 0, 30*time.Second, Fields{})
	if !c.Flush(3 * time.Second) {
		t.Fatal("not delivered")
	}
	ev := a.events()
	if ev[0]["event"] != AppException || !strings.Contains(ev[0]["message"].(string), "boom") || !strings.Contains(ev[0]["stack"].(string), "client_test.go") {
		t.Fatalf("exception: %v", ev[0])
	}
	if ev[1]["event"] != HTTPServerError || ev[1]["http_status"].(float64) != 502 || ev[1]["duration_ms"].(float64) != 812 || ev[1]["category"] != "API" {
		t.Fatalf("api error: %v", ev[1])
	}
	if ev[2]["event"] != HTTPTimeout {
		t.Fatalf("timeout: %v", ev[2])
	}
}

func TestOutageDrainsInBatchWithGap(t *testing.T) {
	a := newFakeAgent(t)
	a.setMode("down")
	c := New(Options{BaseURL: a.URL, DeviceID: "d", CoalesceWindow: -1, MaxBackoff: 200 * time.Millisecond})
	defer c.Close(time.Second)
	for i := 0; i < 5; i++ {
		c.Error("E"+string(rune('0'+i)), Fields{})
	}
	waitFor(t, func() bool { return len(a.requests()) > 0 })
	if c.Pending() != 5 {
		t.Fatalf("pending %d", c.Pending())
	}
	a.setMode("ok")
	if !c.Flush(5 * time.Second) {
		t.Fatal("not drained")
	}
	var gap bool
	for _, e := range a.events() {
		gap = gap || e["event"] == SentinelGap
	}
	batch := false
	for _, r := range a.requests() {
		batch = batch || r.path == "/v1/events/batch"
	}
	if !gap || !batch {
		t.Fatalf("gap %v batch %v", gap, batch)
	}
}

func TestUnauthorizedKeepsBadRequestDrops(t *testing.T) {
	a := newFakeAgent(t)
	a.setMode("unauth")
	c := New(Options{BaseURL: a.URL, DeviceID: "d", MaxBackoff: 100 * time.Millisecond})
	c.Error("KEEP_ME", Fields{})
	if c.Flush(600*time.Millisecond) || c.Pending() != 1 {
		t.Fatalf("401 must keep the event; pending %d", c.Pending())
	}
	c.Close(100 * time.Millisecond)
	a.setMode("bad")
	var got error
	c2 := New(Options{BaseURL: a.URL, DeviceID: "d", OnSendError: func(err error, _ *Event) { got = err }})
	defer c2.Close(time.Second)
	c2.Error("BROKEN", Fields{})
	if !c2.Flush(3*time.Second) || c2.Dropped() != 1 || got == nil || !strings.Contains(got.Error(), "400") {
		t.Fatalf("400 must drop: dropped %d err %v", c2.Dropped(), got)
	}
}

func TestCoalescing(t *testing.T) {
	a := newFakeAgent(t)
	c := New(Options{BaseURL: a.URL, DeviceID: "d", CoalesceWindow: 300 * time.Millisecond})
	defer c.Close(time.Second)
	for i := 0; i < 6; i++ {
		c.Error("READER_NOT_READY", Fields{Message: "poll"})
	}
	waitFor(t, func() bool { return len(a.events()) >= 2 })
	ev := a.events()
	ctx := ev[1]["context"].(map[string]any)
	if len(ev) != 2 || ctx["coalesced_count"].(float64) != 5 {
		t.Fatalf("events: %v", ev)
	}
}

func TestHeartbeatNeedsBeatAndCarriesKind(t *testing.T) {
	a := newFakeAgent(t)
	c := New(Options{BaseURL: a.URL, DeviceID: "d", HeartbeatInterval: 100 * time.Millisecond, Kind: KindServer, Gate: "PAYAPI"})
	defer c.Close(time.Second)
	time.Sleep(700 * time.Millisecond)
	beats := func() (n int, last map[string]any) {
		for _, r := range a.requests() {
			if r.path == "/v1/heartbeat" {
				n++
				last = r.body
			}
		}
		return
	}
	if n, _ := beats(); n != 0 {
		t.Fatalf("heartbeat without Beat(): %d", n)
	}
	c.Beat()
	waitFor(t, func() bool { n, _ := beats(); return n > 0 })
	_, hb := beats()
	if hb["kind"] != "server" || hb["gate"] != "PAYAPI" || hb["sdk_version"] != Version {
		t.Fatalf("heartbeat: %v", hb)
	}
}

func TestAutoBeat(t *testing.T) {
	a := newFakeAgent(t)
	c := New(Options{BaseURL: a.URL, DeviceID: "d", HeartbeatInterval: 100 * time.Millisecond, AutoBeat: true})
	defer c.Close(time.Second)
	waitFor(t, func() bool {
		n := 0
		for _, r := range a.requests() {
			if r.path == "/v1/heartbeat" {
				n++
			}
		}
		return n >= 2
	})
}

func TestOutboxFileSurvivesRestart(t *testing.T) {
	a := newFakeAgent(t)
	a.setMode("down")
	path := filepath.Join(t.TempDir(), "outbox.json")
	c1 := New(Options{BaseURL: a.URL, DeviceID: "d", OutboxPath: path})
	c1.Error("SURVIVES_RESTART", Fields{})
	c1.Close(300 * time.Millisecond)
	if b, _ := os.ReadFile(path); !strings.Contains(string(b), "SURVIVES_RESTART") {
		t.Fatalf("file: %s", b)
	}
	a.setMode("ok")
	c2 := New(Options{BaseURL: a.URL, DeviceID: "d", OutboxPath: path})
	defer c2.Close(time.Second)
	if !c2.Flush(3 * time.Second) {
		t.Fatal("not drained after restart")
	}
}

func TestNeverPanicsWithoutAgent(t *testing.T) {
	c := New(Options{BaseURL: "http://127.0.0.1:1", DeviceID: "d", Timeout: 200 * time.Millisecond})
	c.Error("X", Fields{})
	c.Exception(errors.New("x"), Fields{})
	c.Exception(nil, Fields{})
	c.APIError("/x", 0, 0, Fields{})
	c.Beat()
	if c.Flush(300 * time.Millisecond) {
		t.Fatal("nothing should be delivered")
	}
	c.Close(100 * time.Millisecond)
	c.Error("AFTER_CLOSE", Fields{}) // ignored, no panic
}

func TestEnrollAndConnect(t *testing.T) {
	a := newFakeAgent(t)
	r, err := Enroll(context.Background(), EnrollOptions{BaseURL: a.URL, SiteKey: "site-key-0123456789abcdef", DeviceID: "PCC-API-01", Gate: "PAYAPI", Kind: KindServer})
	if err != nil || r.Token != "tok-PCC-API-01" || a.requests()[0].body["kind"] != "server" {
		t.Fatalf("enroll: %+v %v", r, err)
	}
	if _, err := Enroll(context.Background(), EnrollOptions{BaseURL: a.URL, SiteKey: "wrong", DeviceID: "x", Gate: "G01"}); err == nil || err.(*EnrollError).Status != 401 {
		t.Fatalf("wrong key: %v", err)
	}
	t.Setenv("SENTINEL_SITE_KEY", "site-key-0123456789abcdef")
	tokenFile := filepath.Join(t.TempDir(), "token")
	c, err := Connect(context.Background(), Options{BaseURL: a.URL, DeviceID: "PCC-API-02", Gate: "PAYAPI"}, tokenFile)
	if err != nil {
		t.Fatal(err)
	}
	c.Close(100 * time.Millisecond)
	if b, _ := os.ReadFile(tokenFile); strings.TrimSpace(string(b)) != "tok-PCC-API-02" {
		t.Fatalf("token file: %q", b)
	}
	before := len(a.requests())
	c2, err := Connect(context.Background(), Options{BaseURL: a.URL, DeviceID: "PCC-API-02", Gate: "PAYAPI"}, tokenFile)
	if err != nil {
		t.Fatal(err)
	}
	c2.Close(100 * time.Millisecond)
	if len(a.requests()) != before {
		t.Fatal("enrolled twice")
	}
}

func TestNilClientIsNoOp(t *testing.T) {
	var c *Client
	c.Error("X", Fields{})
	c.APIError("/x", 500, 0, Fields{})
	c.Exception(errors.New("x"), Fields{})
	c.Beat()
	if c.Pending() != 0 || c.Dropped() != 0 || !c.Flush(10*time.Millisecond) {
		t.Fatal("nil client")
	}
	c.Close(0)
}
