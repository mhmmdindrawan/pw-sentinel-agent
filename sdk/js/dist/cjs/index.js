"use strict";
// @parkways/sentinel — Node.js entry point. Browser code imports
// "@parkways/sentinel/browser" instead (no token, no Node modules).
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SDK_VERSION = exports.relayEvents = exports.createRelay = exports.EnrollError = exports.connect = exports.enroll = exports.formatStack = exports.SentinelClient = void 0;
var client_js_1 = require("./client.js");
Object.defineProperty(exports, "SentinelClient", { enumerable: true, get: function () { return client_js_1.SentinelClient; } });
Object.defineProperty(exports, "formatStack", { enumerable: true, get: function () { return client_js_1.formatStack; } });
var enroll_js_1 = require("./enroll.js");
Object.defineProperty(exports, "enroll", { enumerable: true, get: function () { return enroll_js_1.enroll; } });
Object.defineProperty(exports, "connect", { enumerable: true, get: function () { return enroll_js_1.connect; } });
Object.defineProperty(exports, "EnrollError", { enumerable: true, get: function () { return enroll_js_1.EnrollError; } });
var relay_js_1 = require("./relay.js");
Object.defineProperty(exports, "createRelay", { enumerable: true, get: function () { return relay_js_1.createRelay; } });
Object.defineProperty(exports, "relayEvents", { enumerable: true, get: function () { return relay_js_1.relayEvents; } });
__exportStar(require("./events.js"), exports);
var version_js_1 = require("./version.js");
Object.defineProperty(exports, "SDK_VERSION", { enumerable: true, get: function () { return version_js_1.SDK_VERSION; } });
