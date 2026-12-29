"use strict";
// Event names matching the agent's registry.yaml. Using them is optional:
// any name is accepted and the agent gives a new one a stable code.
Object.defineProperty(exports, "__esModule", { value: true });
exports.HIGH_PRIORITY = exports.SENTINEL_GAP = exports.CLOCK_SKEW = exports.SYSTEM_ERROR = exports.DATABASE_ERROR = exports.SERVER_RECOVERED = exports.HTTP_CLIENT_ERROR = exports.HTTP_TIMEOUT = exports.HTTP_SERVER_ERROR = exports.HIGH_LATENCY = exports.NETWORK_DISCONNECTED = exports.PAYMENT_TIMEOUT = exports.PAYMENT_REJECTED = exports.APP_EXCEPTION = exports.APP_CRASHED = exports.APP_STARTED = void 0;
exports.APP_STARTED = "APP_STARTED";
exports.APP_CRASHED = "APP_CRASHED";
exports.APP_EXCEPTION = "APP_EXCEPTION";
exports.PAYMENT_REJECTED = "PAYMENT_REJECTED";
exports.PAYMENT_TIMEOUT = "PAYMENT_TIMEOUT";
exports.NETWORK_DISCONNECTED = "NETWORK_DISCONNECTED";
exports.HIGH_LATENCY = "HIGH_LATENCY";
exports.HTTP_SERVER_ERROR = "HTTP_SERVER_ERROR";
exports.HTTP_TIMEOUT = "HTTP_TIMEOUT";
exports.HTTP_CLIENT_ERROR = "HTTP_CLIENT_ERROR";
exports.SERVER_RECOVERED = "SERVER_RECOVERED";
exports.DATABASE_ERROR = "DATABASE_ERROR";
exports.SYSTEM_ERROR = "SYSTEM_ERROR";
exports.CLOCK_SKEW = "CLOCK_SKEW";
/** Sent by the SDK itself after the agent was unreachable. */
exports.SENTINEL_GAP = "SENTINEL_GAP";
/**
 * Events the registry rates HIGH or CRITICAL. When the outbox is full,
 * other events are dropped first. Keep in sync with agent/registry.yaml
 * (same list as sdk/python HIGH_PRIORITY).
 */
exports.HIGH_PRIORITY = new Set([
    "APP_CRASHED", "APP_EXCEPTION", "PAYMENT_TIMEOUT", "READER_DISCONNECTED", "READER_NOT_READY",
    "MQTT_CONNECT_FAILED", "GATEWAY_SILENT", "NETWORK_DISCONNECTED", "HTTP_SERVER_ERROR", "HTTP_TIMEOUT",
    "DATABASE_ERROR", "GATE_OPEN_FAILED", "PCLESS_DISCONNECTED",
]);
