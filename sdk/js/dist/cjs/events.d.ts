export declare const APP_STARTED = "APP_STARTED";
export declare const APP_CRASHED = "APP_CRASHED";
export declare const APP_EXCEPTION = "APP_EXCEPTION";
export declare const PAYMENT_REJECTED = "PAYMENT_REJECTED";
export declare const PAYMENT_TIMEOUT = "PAYMENT_TIMEOUT";
export declare const NETWORK_DISCONNECTED = "NETWORK_DISCONNECTED";
export declare const HIGH_LATENCY = "HIGH_LATENCY";
export declare const HTTP_SERVER_ERROR = "HTTP_SERVER_ERROR";
export declare const HTTP_TIMEOUT = "HTTP_TIMEOUT";
export declare const HTTP_CLIENT_ERROR = "HTTP_CLIENT_ERROR";
export declare const SERVER_RECOVERED = "SERVER_RECOVERED";
export declare const DATABASE_ERROR = "DATABASE_ERROR";
export declare const SYSTEM_ERROR = "SYSTEM_ERROR";
export declare const CLOCK_SKEW = "CLOCK_SKEW";
/** Sent by the SDK itself after the agent was unreachable. */
export declare const SENTINEL_GAP = "SENTINEL_GAP";
/**
 * Events the registry rates HIGH or CRITICAL. When the outbox is full,
 * other events are dropped first. Keep in sync with agent/registry.yaml
 * (same list as sdk/python HIGH_PRIORITY).
 */
export declare const HIGH_PRIORITY: ReadonlySet<string>;
