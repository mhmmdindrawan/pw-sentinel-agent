package model

// Heartbeat is what an SDK posts to POST /v1/heartbeat. The device is
// identified by its bearer token; DeviceID is only cross-checked.
type Heartbeat struct {
	ProtocolVersion int    `json:"protocol_version,omitempty"`
	DeviceID        string `json:"device_id"`
	AppVersion      string `json:"app_version,omitempty"`
	SDKVersion      string `json:"sdk_version,omitempty"`
	UptimeS         int64  `json:"uptime_s,omitempty"`
	OutboxPending   int    `json:"outbox_pending,omitempty"` // events queued on the kiosk, not yet delivered
	OutboxDropped   int    `json:"outbox_dropped,omitempty"` // events the SDK had to discard since it started
	SentAt          string `json:"sent_at,omitempty"`        // RFC3339, client clock — informational only
	// Platform names the product variant/OS so the dashboard can tell a
	// Tongbao (MQTT + Lubuntu ARM) kiosk from a Windows or Linux one.
	Platform string `json:"platform,omitempty"`
	// Transport is how the kiosk talks to its gate hardware ("mqtt" or
	// "tcp" on Tongbao). One platform runs either, and the same event reads
	// differently on each, so the dashboard shows it next to the platform.
	Transport string `json:"transport,omitempty"`
	// What the kiosk says about itself, set from the gate-out app's own
	// settings so support never has to edit the agent. Name is kept for
	// every device; Gate/POS only move an *enrolled* device.
	Name string `json:"gate_name,omitempty"`
	Gate string `json:"gate,omitempty"`
	POS  string `json:"pos,omitempty"`
	// Kind is kiosk/web/server/desktop/mobile/service; only moves an
	// enrolled device, like Gate/POS.
	Kind string `json:"kind,omitempty"`
}

// EnrollRequest is what a kiosk posts to POST /v1/enroll, authenticated by
// the site's enroll key rather than a device token (it has none yet).
type EnrollRequest struct {
	SiteKey    string `json:"site_key"`
	DeviceID   string `json:"device_id"`
	Gate       string `json:"gate"`
	POS        string `json:"pos,omitempty"`
	Name       string `json:"gate_name,omitempty"`
	Platform   string `json:"platform,omitempty"`
	AppVersion string `json:"app_version,omitempty"`
	Kind       string `json:"kind,omitempty"` // "" = kiosk
}

// DeviceState is the agent's latest knowledge of one device, kept in its
// own table so heartbeats don't bloat the events table. Timestamps are
// RFC3339 UTC on the agent's clock; empty means "never".
type DeviceState struct {
	DeviceID        string `json:"device_id"`
	LastHeartbeatAt string `json:"last_heartbeat_at,omitempty"`
	LastEventAt     string `json:"last_event_at,omitempty"`
	AppVersion      string `json:"app_version,omitempty"`
	SDKVersion      string `json:"sdk_version,omitempty"`
	UptimeS         int64  `json:"uptime_s,omitempty"`
	OutboxPending   int    `json:"outbox_pending"`
	OutboxDropped   int    `json:"outbox_dropped"`
	RemoteAddr      string `json:"remote_addr,omitempty"`
	Platform        string `json:"platform,omitempty"`
	Transport       string `json:"transport,omitempty"`
	Name            string `json:"name,omitempty"`
}

// StatusChange is one row of status_history: the device entered Status at
// Since (RFC3339 UTC, agent clock).
type StatusChange struct {
	Status string `json:"status"`
	Since  string `json:"since"`
}

// EventFilter narrows GET /v1/events. Zero values mean "no filter".
// Since/Until compare against received_at (agent clock, RFC3339 UTC).
type EventFilter struct {
	DeviceID  string
	Location  string
	Gate      string
	ErrorCode string
	Event     string
	Severity  string // minimum severity: MEDIUM also returns HIGH and CRITICAL
	Since     string
	Until     string
	BeforeID  int64 // pagination: only rows with id < BeforeID
	AfterID   int64 // only rows with id > AfterID, returned oldest first
	Limit     int
}

// DeviceErrorStats summarises one device's recent non-INFO events for the
// fleet view.
type DeviceErrorStats struct {
	Errors1h    int          `json:"errors_1h"`
	Errors24h   int          `json:"errors_24h"`
	WorstRecent string       `json:"worst_recent_severity,omitempty"` // within the status error window
	LastError   *StoredEvent `json:"last_error,omitempty"`
}

// FleetDevice is one row of GET /v1/fleet.
type FleetDevice struct {
	DeviceID string `json:"device_id"`
	Location string `json:"location"`
	Gate     string `json:"gate"`
	POS      string `json:"pos,omitempty"`
	// Kind is "kiosk" for a gate machine, otherwise the kind of
	// application (web, server, desktop, mobile, service).
	Kind     string `json:"kind"`
	Status   string `json:"status"`
	Color    string `json:"color"`
	LastSeen string `json:"last_seen,omitempty"`
	// StatusSince is when the device entered its current Status, from
	// status_history; empty until the tracker has observed a change.
	StatusSince string `json:"status_since,omitempty"`
	Enrolled    bool   `json:"enrolled"` // registered itself with the site key
	DeviceState
	DeviceErrorStats
}
