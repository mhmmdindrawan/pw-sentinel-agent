// Event names matching the agent's registry.yaml. Using them is optional:
// any name is accepted and the agent gives a new one a stable code.

export const APP_STARTED = "APP_STARTED";
export const APP_CRASHED = "APP_CRASHED";
export const APP_EXCEPTION = "APP_EXCEPTION";
export const PAYMENT_REJECTED = "PAYMENT_REJECTED";
export const PAYMENT_TIMEOUT = "PAYMENT_TIMEOUT";
export const NETWORK_DISCONNECTED = "NETWORK_DISCONNECTED";
export const HIGH_LATENCY = "HIGH_LATENCY";
export const HTTP_SERVER_ERROR = "HTTP_SERVER_ERROR";
export const HTTP_TIMEOUT = "HTTP_TIMEOUT";
export const HTTP_CLIENT_ERROR = "HTTP_CLIENT_ERROR";
export const SERVER_RECOVERED = "SERVER_RECOVERED";
export const DATABASE_ERROR = "DATABASE_ERROR";
export const SYSTEM_ERROR = "SYSTEM_ERROR";
export const CLOCK_SKEW = "CLOCK_SKEW";
/** Sent by the SDK itself after the agent was unreachable. */
export const SENTINEL_GAP = "SENTINEL_GAP";

/**
 * Events the registry rates HIGH or CRITICAL. When the outbox is full,
 * other events are dropped first. Keep in sync with agent/registry.yaml
 * (same list as sdk/python HIGH_PRIORITY).
 */
export const HIGH_PRIORITY: ReadonlySet<string> = new Set([
  "APP_CRASHED", "APP_EXCEPTION", "PAYMENT_TIMEOUT", "READER_DISCONNECTED", "READER_NOT_READY",
  "MQTT_CONNECT_FAILED", "GATEWAY_SILENT", "NETWORK_DISCONNECTED", "HTTP_SERVER_ERROR", "HTTP_TIMEOUT",
  "DATABASE_ERROR", "GATE_OPEN_FAILED", "PCLESS_DISCONNECTED",
]);
