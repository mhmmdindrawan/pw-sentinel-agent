// Package sentinel reports errors from Go services to a Parkways Sentinel
// agent. It behaves like every other Sentinel SDK (docs/protocol-v1.md,
// "SDK requirements"):
//
//   - Calls return at once and never panic; a goroutine sends in the
//     background.
//   - Events wait in an outbox (memory, or a JSON file with OutboxPath) until
//     the agent acknowledged them; each carries an event_id so retries are
//     deduplicated.
//   - Failures back off 1 s, 2 s, 4 s … up to 60 s; a backlog drains in
//     batches of up to 100.
//   - The same problem repeating within 60 s is sent once, then as one
//     summary with a count.
//   - After an outage a SENTINEL_GAP event says how long and what was lost.
//   - A heartbeat goes out at most once a minute while Beat() is called (or
//     on its own with AutoBeat).
package sentinel

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"time"
)

// Version of this SDK, sent with every heartbeat.
const Version = "0.5.0"

const (
	tickInterval       = 500 * time.Millisecond
	maxBatch           = 100
	maxRequestsPerTick = 10
	expireInterval     = time.Minute
	persistInterval    = time.Second
	maxStackLines      = 64
)

// Event is the wire format of one event (docs/protocol-v1.md).
type Event struct {
	Event          string         `json:"event"`
	DeviceID       string         `json:"device_id"`
	EventID        string         `json:"event_id"`
	OccurredAt     string         `json:"occurred_at"`
	Message        string         `json:"message,omitempty"`
	Category       string         `json:"category,omitempty"`
	Severity       string         `json:"severity,omitempty"`
	Device         string         `json:"device,omitempty"`
	TransactionRef string         `json:"transaction_ref,omitempty"`
	RetryCount     *int           `json:"retry_count,omitempty"`
	Endpoint       string         `json:"endpoint,omitempty"`
	HTTPStatus     *int           `json:"http_status,omitempty"`
	DurationMS     *int64         `json:"duration_ms,omitempty"`
	AppVersion     string         `json:"app_version,omitempty"`
	Context        map[string]any `json:"context,omitempty"`
	Stack          string         `json:"stack,omitempty"`
}

// Fields are the optional parts of an event. Never put secrets in Message
// or Context.
type Fields struct {
	Message        string
	Category       string
	Severity       string // Info … Critical; empty = the registry's default
	Device         string // sub-device (reader, printer…), not the machine
	TransactionRef string
	RetryCount     *int
	Endpoint       string
	HTTPStatus     int           // 0 = not set
	Duration       time.Duration // 0 = not set
	AppVersion     string
	Stack          string
	Context        map[string]any
}

// Options configure a Client. Zero values take the defaults shown.
type Options struct {
	DeviceID   string // unique per running instance, e.g. "BAD-PAYAPI-01"
	BaseURL    string // agent URL; default http://127.0.0.1:8787
	Token      string // device token from Enroll or `sentinel-agent device add`
	AppVersion string
	Timeout    time.Duration // per request; default 2 s
	// OnSendError is called from the sender goroutine after a failed request.
	OnSendError func(err error, ev *Event)
	// OutboxPath keeps undelivered events in a JSON file across restarts.
	OutboxPath     string
	OutboxMaxRows  int           // default 10 000
	OutboxMaxAge   time.Duration // default 7 days
	CoalesceWindow time.Duration // default 60 s; negative disables
	// HeartbeatInterval defaults to 60 s; negative disables heartbeats.
	HeartbeatInterval time.Duration
	MaxBackoff        time.Duration // default 60 s
	BatchSize         int           // default 50, at most 100
	Platform          string        // default runtime.GOOS
	Gate              string        // kiosk gate code, or the application's label (A–Z 0–9, ≤ 16)
	GateName          string        // human name on the dashboard
	POS               string
	Transport         string
	Kind              string // KindKiosk, KindWeb, KindServer …
	// AutoBeat heartbeats on a timer, for services without a main loop.
	AutoBeat bool
}

type window struct {
	start       time.Time
	count       int
	first, last string
	template    Event
}

// Client sends events to one agent. Safe for concurrent use. Every method
// is a no-op on a nil *Client, so an app keeps running when Connect failed.
type Client struct {
	o            Options
	urlEvent     string
	urlBatch     string
	urlHeartbeat string
	http         *http.Client
	started      time.Time

	mu                 sync.Mutex
	outbox             *outbox
	windows            map[string]*window
	dropped            int
	failures           int
	nextAttempt        time.Time
	offlineSince       time.Time // zero = online
	droppedAtOffline   int
	pendingAtReconnect int
	batchSupported     bool
	heartbeatSupported bool
	lastBeat           time.Time
	lastHeartbeat      time.Time
	lastExpire         time.Time
	lastPersist        time.Time
	closed             bool

	kick chan struct{}
	stop chan struct{}
	done chan struct{}
}

type permanentError struct{ msg string }

func (e *permanentError) Error() string { return e.msg }

type httpError struct {
	status int
	detail string
}

func (e *httpError) Error() string {
	if e.detail != "" {
		return fmt.Sprintf("HTTP %d from agent: %s", e.status, e.detail)
	}
	return fmt.Sprintf("HTTP %d from agent", e.status)
}

// New starts a client and its sender goroutine. Call Close when done.
func New(o Options) *Client {
	if o.BaseURL == "" {
		o.BaseURL = "http://127.0.0.1:8787"
	}
	if o.Timeout <= 0 {
		o.Timeout = 2 * time.Second
	}
	if o.OutboxMaxRows <= 0 {
		o.OutboxMaxRows = 10000
	}
	if o.OutboxMaxAge <= 0 {
		o.OutboxMaxAge = 7 * 24 * time.Hour
	}
	if o.CoalesceWindow == 0 {
		o.CoalesceWindow = time.Minute
	}
	if o.HeartbeatInterval == 0 {
		o.HeartbeatInterval = time.Minute
	}
	if o.MaxBackoff <= 0 {
		o.MaxBackoff = time.Minute
	}
	if o.BatchSize <= 0 {
		o.BatchSize = 50
	}
	if o.BatchSize > maxBatch {
		o.BatchSize = maxBatch
	}
	if o.Platform == "" {
		o.Platform = runtime.GOOS
	}
	base := strings.TrimRight(o.BaseURL, "/")
	c := &Client{
		o: o, urlEvent: base + "/v1/events", urlBatch: base + "/v1/events/batch", urlHeartbeat: base + "/v1/heartbeat",
		http: &http.Client{Timeout: o.Timeout}, started: time.Now(),
		windows: map[string]*window{}, batchSupported: true, heartbeatSupported: true,
		kick: make(chan struct{}, 1), stop: make(chan struct{}), done: make(chan struct{}),
	}
	ob, err := newOutbox(o.OutboxPath, o.OutboxMaxRows)
	if err != nil {
		c.report(fmt.Errorf("outbox %s unreadable, using memory: %w", o.OutboxPath, err), nil)
		ob, _ = newOutbox("", o.OutboxMaxRows)
	}
	c.outbox = ob
	go c.run()
	return c
}

// FromEnv fills empty options from SENTINEL_AGENT_URL, SENTINEL_DEVICE_ID,
// SENTINEL_TOKEN, SENTINEL_KIND, SENTINEL_GATE and SENTINEL_GATE_NAME.
func FromEnv(o Options) Options {
	set := func(dst *string, key string) {
		if *dst == "" {
			*dst = os.Getenv(key)
		}
	}
	set(&o.BaseURL, "SENTINEL_AGENT_URL")
	set(&o.DeviceID, "SENTINEL_DEVICE_ID")
	set(&o.Token, "SENTINEL_TOKEN")
	set(&o.Kind, "SENTINEL_KIND")
	set(&o.Gate, "SENTINEL_GATE")
	set(&o.GateName, "SENTINEL_GATE_NAME")
	return o
}

// ---------------------------------------------------------------------
// Public API: returns at once, never panics.

// Error reports one event, e.g. c.Error("PAYMENT_TIMEOUT", sentinel.Fields{Message: "…", Severity: sentinel.High}).
func (c *Client) Error(event string, f Fields) {
	if c == nil {
		return
	}
	defer func() { _ = recover() }()
	e := &Event{
		Event: event, DeviceID: c.o.DeviceID, EventID: newUUID(), OccurredAt: nowISO(),
		Message: f.Message, Category: f.Category, Severity: f.Severity, Device: f.Device,
		TransactionRef: f.TransactionRef, RetryCount: f.RetryCount, Endpoint: f.Endpoint, Stack: f.Stack,
	}
	if f.HTTPStatus != 0 {
		s := f.HTTPStatus
		e.HTTPStatus = &s
	}
	if f.Duration != 0 {
		ms := f.Duration.Milliseconds()
		e.DurationMS = &ms
	}
	e.AppVersion = f.AppVersion
	if e.AppVersion == "" {
		e.AppVersion = c.o.AppVersion
	}
	if len(f.Context) > 0 {
		e.Context = make(map[string]any, len(f.Context))
		for k, v := range f.Context {
			e.Context[k] = v
		}
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	if c.coalesceLocked(e) {
		c.storeLocked(e)
	}
	c.mu.Unlock()
	c.nudge()
}

// APIError reports a failed HTTP call: HTTP_TIMEOUT when status is 0,
// HTTP_SERVER_ERROR for 5xx, HTTP_CLIENT_ERROR otherwise.
func (c *Client) APIError(endpoint string, status int, d time.Duration, f Fields) {
	event := HTTPClientError
	switch {
	case status == 0:
		event = HTTPTimeout
	case status >= 500:
		event = HTTPServerError
	}
	if f.Category == "" {
		f.Category = "API"
	}
	f.Endpoint, f.HTTPStatus, f.Duration = endpoint, status, d
	c.Error(event, f)
}

// Exception reports an error with the caller's stack (APP_EXCEPTION, HIGH).
func (c *Client) Exception(err error, f Fields) {
	if c == nil || err == nil {
		return
	}
	if f.Message == "" {
		f.Message = fmt.Sprintf("%T: %v", err, err)
		if len(f.Message) > 500 {
			f.Message = f.Message[:500] + "…"
		}
	}
	if f.Stack == "" {
		f.Stack = trimStack(debug.Stack())
	}
	c.Error(AppException, f)
}

// Recover, deferred at the top of main or a goroutine, records a panic as
// APP_CRASHED (saved to the outbox file when set) and panics again so the
// program still crashes as it would have:
//
//	defer client.Recover()
func (c *Client) Recover() {
	r := recover()
	if r == nil {
		return
	}
	if c == nil {
		panic(r)
	}
	c.Error(AppCrashed, Fields{Severity: Critical, Message: fmt.Sprint("panic: ", r), Stack: trimStack(debug.Stack())})
	c.persist(true)
	panic(r)
}

// Beat marks the app as alive; call it from the main loop.
func (c *Client) Beat() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.lastBeat = time.Now()
	c.mu.Unlock()
}

// Pending is the number of events not yet acknowledged by the agent.
func (c *Client) Pending() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.outbox.count()
}

// Dropped is the number of events discarded since start.
func (c *Client) Dropped() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.dropped
}

// Flush waits up to timeout for everything queued to be delivered; true if nothing is pending.
func (c *Client) Flush(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if c.Pending() == 0 {
			return true
		}
		c.nudge()
		time.Sleep(20 * time.Millisecond)
	}
	return c.Pending() == 0
}

// Close makes a last delivery attempt, then stops. Undelivered events stay
// in the outbox file for the next start.
func (c *Client) Close(timeout time.Duration) {
	if c == nil {
		return
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	for _, s := range c.flushWindowsLocked(time.Now(), true) {
		c.storeLocked(s)
	}
	c.mu.Unlock()
	c.Flush(timeout)
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	close(c.stop)
	<-c.done
	c.persist(true)
}

// ---------------------------------------------------------------------
// Caller side (mutex held), no I/O.

func (c *Client) nudge() {
	select {
	case c.kick <- struct{}{}:
	default:
	}
}

func (c *Client) storeLocked(evs ...*Event) {
	c.dropped += c.outbox.add(evs, time.Now().UnixMilli())
}

func (c *Client) coalesceLocked(e *Event) bool {
	if c.o.CoalesceWindow < 0 {
		return true
	}
	status := 0
	if e.HTTPStatus != nil {
		status = *e.HTTPStatus
	}
	key := fmt.Sprintf("%s\x00%s\x00%s\x00%s\x00%d", e.Event, e.Device, e.Category, e.Endpoint, status)
	now := time.Now()
	w := c.windows[key]
	if w == nil || now.Sub(w.start) >= c.o.CoalesceWindow {
		if w != nil {
			if s := closeWindow(w); s != nil {
				c.storeLocked(s)
			}
		}
		c.windows[key] = &window{start: now, template: *e}
		return true
	}
	w.count++
	w.last = e.OccurredAt
	if w.first == "" {
		w.first = e.OccurredAt
	}
	return false
}

func (c *Client) flushWindowsLocked(now time.Time, force bool) []*Event {
	var out []*Event
	for k, w := range c.windows {
		if force || now.Sub(w.start) >= c.o.CoalesceWindow {
			if s := closeWindow(w); s != nil {
				out = append(out, s)
			}
			delete(c.windows, k)
		}
	}
	return out
}

func closeWindow(w *window) *Event {
	if w.count == 0 {
		return nil
	}
	s := w.template
	s.EventID = newUUID()
	s.OccurredAt = w.last
	s.Message = fmt.Sprintf("repeated %d more time(s) after the first report", w.count)
	ctx := map[string]any{}
	for k, v := range w.template.Context {
		ctx[k] = v
	}
	ctx["coalesced_count"] = w.count
	ctx["first_seen"] = w.first
	ctx["last_seen"] = w.last
	s.Context = ctx
	return &s
}

// ---------------------------------------------------------------------
// Sender goroutine.

func (c *Client) run() {
	defer close(c.done)
	t := time.NewTicker(tickInterval)
	defer t.Stop()
	for {
		select {
		case <-c.stop:
			return
		case <-t.C:
		case <-c.kick:
		}
		c.tick()
	}
}

func (c *Client) tick() {
	defer func() {
		if r := recover(); r != nil {
			c.report(fmt.Errorf("sentinel sender: %v", r), nil)
		}
	}()
	now := time.Now()
	c.mu.Lock()
	if c.o.AutoBeat {
		c.lastBeat = now
	}
	for _, s := range c.flushWindowsLocked(now, false) {
		c.storeLocked(s)
	}
	if now.Sub(c.lastExpire) >= expireInterval {
		c.lastExpire = now
		c.dropped += c.outbox.expire(now.Add(-c.o.OutboxMaxAge).UnixMilli())
	}
	ready := !now.Before(c.nextAttempt)
	c.mu.Unlock()
	if ready {
		c.deliver()
	}
	c.mu.Lock()
	ready = !time.Now().Before(c.nextAttempt)
	c.mu.Unlock()
	if ready {
		c.maybeHeartbeat()
	}
	if time.Since(c.lastPersist) >= persistInterval {
		c.lastPersist = time.Now()
		c.persist(false)
	}
}

func (c *Client) persist(force bool) {
	c.mu.Lock()
	if force {
		c.outbox.dirty = c.outbox.dirty || c.outbox.path != ""
	}
	b := c.outbox.snapshot()
	path := c.outbox.path
	c.mu.Unlock()
	if b == nil {
		return
	}
	if err := writeFile(path, b); err != nil {
		c.mu.Lock()
		c.outbox.dirty = true
		c.mu.Unlock()
		c.report(err, nil)
	}
}

func (c *Client) deliver() {
	for i := 0; i < maxRequestsPerTick; i++ {
		c.mu.Lock()
		n := 1
		if c.batchSupported {
			n = c.o.BatchSize
		}
		rows := c.outbox.peek(n)
		if len(rows) == 0 {
			c.mu.Unlock()
			return
		}
		if !c.offlineSince.IsZero() {
			c.pendingAtReconnect = c.outbox.count()
		}
		c.mu.Unlock()

		var done, retry []int64
		var err error
		if len(rows) > 1 {
			done, retry, err = c.sendBatch(rows)
		} else {
			done, retry, err = c.sendOne(rows[0])
		}
		if err != nil {
			c.onFailure(err, rows[0].Payload)
			return
		}
		c.mu.Lock()
		c.outbox.delete(done)
		c.mu.Unlock()
		if len(retry) > 0 {
			c.onFailure(fmt.Errorf("agent asked to retry %d event(s)", len(retry)), rows[0].Payload)
			return
		}
		c.onSuccess()
	}
}

func (c *Client) sendOne(r *row) ([]int64, []int64, error) {
	_, err := c.post(c.urlEvent, r.Payload)
	var perm *permanentError
	if errors.As(err, &perm) {
		c.mu.Lock()
		c.dropped++
		c.mu.Unlock()
		c.report(err, r.Payload)
		err = nil
	}
	if err != nil {
		return nil, nil, err
	}
	return []int64{r.ID}, nil, nil
}

func (c *Client) sendBatch(rows []*row) ([]int64, []int64, error) {
	evs := make([]*Event, len(rows))
	for i, r := range rows {
		evs[i] = r.Payload
	}
	raw, err := c.post(c.urlBatch, map[string]any{"events": evs})
	var perm *permanentError
	var he *httpError
	if errors.As(err, &perm) || (errors.As(err, &he) && he.status == 404) {
		// Refused as a whole, or an agent without the batch endpoint: one by one.
		c.mu.Lock()
		c.batchSupported = false
		c.mu.Unlock()
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	var resp struct {
		Results []struct {
			Status    string `json:"status"`
			Error     string `json:"error"`
			Retryable bool   `json:"retryable"`
		} `json:"results"`
	}
	if json.Unmarshal(raw, &resp) != nil || len(resp.Results) != len(rows) {
		return nil, nil, errors.New("malformed batch response")
	}
	var done, retry []int64
	for i, res := range resp.Results {
		if res.Status == "error" {
			if res.Retryable {
				retry = append(retry, rows[i].ID)
				continue
			}
			c.mu.Lock()
			c.dropped++
			c.mu.Unlock()
			c.report(&permanentError{res.Error}, rows[i].Payload)
		}
		done = append(done, rows[i].ID)
	}
	return done, retry, nil
}

func (c *Client) maybeHeartbeat() {
	c.mu.Lock()
	if c.lastBeat.IsZero() || c.o.HeartbeatInterval < 0 || !c.heartbeatSupported {
		c.mu.Unlock()
		return
	}
	now := time.Now()
	if !c.lastHeartbeat.IsZero() {
		if !c.lastBeat.After(c.lastHeartbeat) || now.Sub(c.lastHeartbeat) < c.o.HeartbeatInterval {
			c.mu.Unlock()
			return // no beat since the last one (app may be hung), or too soon
		}
	}
	body := map[string]any{
		"device_id": c.o.DeviceID, "sdk_version": Version, "uptime_s": int64(now.Sub(c.started).Seconds()),
		"outbox_pending": c.outbox.count(), "outbox_dropped": c.dropped, "sent_at": nowISO(), "platform": c.o.Platform,
	}
	for k, v := range map[string]string{"gate": c.o.Gate, "gate_name": c.o.GateName, "pos": c.o.POS,
		"transport": c.o.Transport, "kind": c.o.Kind, "app_version": c.o.AppVersion} {
		if v != "" {
			body[k] = v
		}
	}
	if !c.offlineSince.IsZero() {
		c.pendingAtReconnect = c.outbox.count()
	}
	c.mu.Unlock()

	_, err := c.post(c.urlHeartbeat, body)
	var he *httpError
	if errors.As(err, &he) && he.status == 404 {
		c.mu.Lock()
		c.heartbeatSupported = false // agent predates heartbeats: not an outage
		c.mu.Unlock()
		return
	}
	if err != nil {
		c.onFailure(err, nil)
		return
	}
	c.mu.Lock()
	c.lastHeartbeat = now
	c.mu.Unlock()
	c.onSuccess()
}

func (c *Client) post(url string, body any) ([]byte, error) {
	b, err := json.Marshal(body)
	if err != nil {
		return nil, &permanentError{err.Error()}
	}
	ctx, cancel := context.WithTimeout(context.Background(), c.o.Timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(b))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.o.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.o.Token)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		var e struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(raw, &e)
		s := resp.StatusCode
		// 401: token not (yet) known; 404: endpoint missing; 408/429/5xx:
		// agent trouble — all worth retrying. Other 4xx: payload unacceptable.
		if s >= 400 && s < 500 && s != 401 && s != 404 && s != 408 && s != 429 {
			return nil, &permanentError{(&httpError{s, e.Error}).Error()}
		}
		return nil, &httpError{s, e.Error}
	}
	return raw, nil
}

func (c *Client) onFailure(err error, ev *Event) {
	c.mu.Lock()
	c.failures++
	delay := time.Second << uint(c.failures-1)
	if delay > c.o.MaxBackoff || delay <= 0 {
		delay = c.o.MaxBackoff
	}
	c.nextAttempt = time.Now().Add(delay)
	if c.offlineSince.IsZero() {
		c.offlineSince = time.Now()
		c.droppedAtOffline = c.dropped
	}
	c.mu.Unlock()
	c.report(err, ev)
}

func (c *Client) onSuccess() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.failures = 0
	c.nextAttempt = time.Time{}
	if c.offlineSince.IsZero() {
		return
	}
	offline := int64(time.Since(c.offlineSince).Seconds())
	lost := c.dropped - c.droppedAtOffline
	held := c.pendingAtReconnect
	c.offlineSince = time.Time{}
	c.pendingAtReconnect = 0
	gap := &Event{
		Event: SentinelGap, DeviceID: c.o.DeviceID, EventID: newUUID(), OccurredAt: nowISO(),
		Message:    fmt.Sprintf("agent unreachable for %ds; %d event(s) held and now delivered, %d lost", offline, held, lost),
		Context:    map[string]any{"offline_seconds": offline, "pending_at_reconnect": held, "dropped": lost},
		AppVersion: c.o.AppVersion,
	}
	if lost > 0 {
		gap.Severity = Medium
	}
	c.storeLocked(gap)
}

func (c *Client) report(err error, ev *Event) {
	if c.o.OnSendError == nil {
		return
	}
	defer func() { _ = recover() }()
	c.o.OnSendError(err, ev)
}

func nowISO() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z07:00") }

// newUUID returns a random (version 4) UUID.
func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// trimStack keeps the first maxStackLines lines of a goroutine dump.
func trimStack(s []byte) string {
	lines := strings.Split(strings.TrimRight(string(s), "\n"), "\n")
	if len(lines) > maxStackLines {
		lines = lines[:maxStackLines]
	}
	return strings.Join(lines, "\n")
}
