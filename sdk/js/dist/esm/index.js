// @parkways/sentinel — Node.js entry point. Browser code imports
// "@parkways/sentinel/browser" instead (no token, no Node modules).
export { SentinelClient, formatStack } from "./client.js";
export { enroll, connect, EnrollError } from "./enroll.js";
export { createRelay, relayEvents } from "./relay.js";
export * from "./events.js";
export { SDK_VERSION } from "./version.js";
