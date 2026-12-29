package sentinel

import "strings"

// Event names matching the agent's registry.yaml. Using them is optional:
// any UPPER_SNAKE_CASE name is accepted and the agent gives it a code.
const (
	AppStarted        = "APP_STARTED"
	AppCrashed        = "APP_CRASHED"
	AppException      = "APP_EXCEPTION"
	PaymentRejected   = "PAYMENT_REJECTED"
	PaymentTimeout    = "PAYMENT_TIMEOUT"
	NetworkDisconnect = "NETWORK_DISCONNECTED"
	HighLatency       = "HIGH_LATENCY"
	HTTPServerError   = "HTTP_SERVER_ERROR"
	HTTPTimeout       = "HTTP_TIMEOUT"
	HTTPClientError   = "HTTP_CLIENT_ERROR"
	ServerRecovered   = "SERVER_RECOVERED"
	DatabaseError     = "DATABASE_ERROR"
	SystemError       = "SYSTEM_ERROR"
	ClockSkew         = "CLOCK_SKEW"
	SentinelGap       = "SENTINEL_GAP" // sent by the SDK after an outage
)

// Severities, lowest to highest.
const (
	Info     = "INFO"
	Low      = "LOW"
	Medium   = "MEDIUM"
	High     = "HIGH"
	Critical = "CRITICAL"
)

// Kinds of device. Anything but KindKiosk is listed under "Aplikasi".
const (
	KindKiosk   = "kiosk"
	KindWeb     = "web"
	KindServer  = "server"
	KindDesktop = "desktop"
	KindMobile  = "mobile"
	KindService = "service"
)

// highPriority: events the registry rates HIGH or CRITICAL; kept longest
// when the outbox is full. Same list as the Python SDK's HIGH_PRIORITY.
var highPriority = map[string]bool{
	"APP_CRASHED": true, "APP_EXCEPTION": true, "PAYMENT_TIMEOUT": true, "READER_DISCONNECTED": true,
	"READER_NOT_READY": true, "MQTT_CONNECT_FAILED": true, "GATEWAY_SILENT": true, "NETWORK_DISCONNECTED": true,
	"HTTP_SERVER_ERROR": true, "HTTP_TIMEOUT": true, "DATABASE_ERROR": true, "GATE_OPEN_FAILED": true,
	"PCLESS_DISCONNECTED": true,
}

func isHighPriority(e *Event) bool {
	s := strings.ToUpper(e.Severity)
	return highPriority[e.Event] || s == High || s == Critical
}
