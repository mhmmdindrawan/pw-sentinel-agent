export type Severity = "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
/** kiosk = gate machine; anything else is listed under "Aplikasi" on the dashboard. */
export type Kind = "kiosk" | "web" | "server" | "desktop" | "mobile" | "service";
/** The wire format of one event (docs/protocol-v1.md). */
export interface EventPayload {
    event: string;
    device_id: string;
    event_id: string;
    occurred_at: string;
    message?: string;
    category?: string;
    severity?: string;
    device?: string;
    transaction_ref?: string;
    retry_count?: number;
    endpoint?: string;
    http_status?: number;
    duration_ms?: number;
    app_version?: string;
    context?: Record<string, unknown>;
    stack?: string;
}
export interface ErrorOptions {
    message?: string;
    category?: string;
    severity?: Severity | string;
    /** Sub-device (reader, printer…), not the machine itself. */
    device?: string;
    transactionRef?: string;
    retryCount?: number;
    endpoint?: string;
    httpStatus?: number;
    durationMs?: number;
    appVersion?: string;
    /** Preformatted stack trace. */
    stack?: string;
    /** Free-form details, shown on the event. Never put secrets here. */
    context?: Record<string, unknown>;
}
export interface ClientOptions {
    /** Unique and stable per running instance, e.g. "BAD-WEBADM-01". */
    deviceId: string;
    /** Agent URL, e.g. "http://100.80.1.5:8787". */
    baseUrl?: string;
    /** Device token from enroll() or `sentinel-agent device add`. */
    token?: string;
    appVersion?: string;
    /** Per request; default 2000 ms. */
    timeoutMs?: number;
    /** Called from the background sender after a failed request. Exceptions it throws are ignored. */
    onSendError?: (err: unknown, payload?: EventPayload) => void;
    /** JSON file that keeps undelivered events across restarts. Default: memory only. */
    outboxPath?: string;
    outboxMaxRows?: number;
    outboxMaxAgeDays?: number;
    /** 0 disables coalescing. Default 60000. */
    coalesceWindowMs?: number;
    heartbeatIntervalMs?: number;
    maxBackoffMs?: number;
    batchSize?: number;
    /** Shown on the card: "node", "linux", "windows"… Default: the OS. */
    platform?: string;
    /** Gate code for a kiosk, short label (A–Z 0–9, ≤ 16) for an application. */
    gate?: string;
    /** Human name shown on the dashboard. */
    gateName?: string;
    pos?: string;
    transport?: string;
    kind?: Kind;
    /**
     * Beat on a timer instead of from the app's main loop. For servers and
     * workers that have no main loop; the heartbeat then stops only when the
     * process (or its event loop) stops.
     */
    autoBeat?: boolean;
}
/** Formats an Error's stack, keeping the message line and the innermost frames. */
export declare function formatStack(err: unknown): string | undefined;
export declare class SentinelClient {
    private readonly deviceId;
    private readonly urlEvent;
    private readonly urlBatch;
    private readonly urlHeartbeat;
    private readonly token?;
    private readonly appVersion?;
    private readonly timeoutMs;
    private readonly onSendError?;
    private readonly platform;
    private readonly identity;
    private readonly outbox;
    private readonly outboxMaxAgeMs;
    private readonly batchSize;
    private readonly maxBackoffMs;
    private readonly coalesceWindowMs;
    private readonly heartbeatIntervalMs;
    private readonly autoBeat;
    private batchSupported;
    private heartbeatSupported;
    private failures;
    private nextAttempt;
    private offlineSince;
    private droppedCount;
    private droppedAtOffline;
    private pendingAtReconnect;
    private windows;
    private readonly started;
    private lastBeat;
    private lastHeartbeat;
    private lastExpire;
    private lastPersist;
    private busy;
    private closed;
    private timer;
    private crashHook?;
    constructor(opts: ClientOptions);
    /**
     * Builds a client from SENTINEL_AGENT_URL, SENTINEL_DEVICE_ID,
     * SENTINEL_TOKEN, SENTINEL_KIND, SENTINEL_GATE and SENTINEL_GATE_NAME.
     * Explicit options win over the environment.
     */
    static fromEnv(overrides?: Partial<ClientOptions>): SentinelClient;
    /** Reports one event, e.g. error("PAYMENT_TIMEOUT", { message: "…", context: { order: 12 } }). */
    error(event: string, opts?: ErrorOptions): void;
    /**
     * A failed HTTP call: HTTP_TIMEOUT without a status, HTTP_SERVER_ERROR for
     * 5xx, HTTP_CLIENT_ERROR otherwise (unless `opts.event` says).
     */
    apiError(endpoint: string, statusCode?: number, durationMs?: number, opts?: ErrorOptions & {
        event?: string;
    }): void;
    /** An exception with its stack trace (APP_EXCEPTION, HIGH, unless opts.event says). */
    exception(err: unknown, opts?: ErrorOptions & {
        event?: string;
    }): void;
    /** Call from the app's main loop; a heartbeat goes out at most once per interval while beats keep coming. */
    beat(): void;
    /** Events not yet acknowledged by the agent. */
    pending(): number;
    /** Events discarded since start (outbox full, expired, rejected). */
    dropped(): number;
    /** Waits up to timeoutMs for everything queued to be delivered; true if nothing is pending. */
    flush(timeoutMs?: number): Promise<boolean>;
    /** Last delivery attempt, then stop. Undelivered events stay in the outbox file for the next start. */
    close(timeoutMs?: number): Promise<void>;
    /**
     * Records a crash (uncaught exception or unhandled rejection) as
     * APP_CRASHED. Node's own crash behaviour is unchanged; with `outboxPath`
     * the event is saved to disk and delivered on the next start.
     */
    captureUncaught(): this;
    private kick;
    private store;
    /** True if the event should be sent now; repeats inside the window are only counted. */
    private coalesce;
    private flushWindows;
    private tick;
    private expire;
    private deliver;
    private sendOne;
    private sendBatch;
    private maybeHeartbeat;
    private post;
    private onFailure;
    private onSuccess;
    private report;
}
