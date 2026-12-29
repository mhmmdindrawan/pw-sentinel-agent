export interface BrowserOptions {
    /** Same-origin URL served by createRelay(), e.g. "/api/sentinel". */
    endpoint: string;
    appVersion?: string;
    /** Report window errors and unhandled rejections. Default true. */
    captureGlobal?: boolean;
    /** Events per minute this page may send. Default 20. */
    perMinute?: number;
    /** Batch interval. Default 3000 ms. */
    flushMs?: number;
}
export interface ReportOptions {
    message?: string;
    severity?: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
    context?: Record<string, string | number | boolean | null>;
    stack?: string;
}
export declare class BrowserReporter {
    private readonly opts;
    private queue;
    private seen;
    private windowStart;
    private sentInWindow;
    private timer;
    constructor(opts: BrowserOptions);
    /** Reports one event. Names are UPPER_SNAKE_CASE, e.g. "CHECKOUT_FAILED". */
    report(event: string, o?: ReportOptions): void;
    /** An exception with its stack (BROWSER_ERROR, MEDIUM unless said otherwise). */
    exception(err: unknown, o?: ReportOptions & {
        event?: string;
    }): void;
    /** A failed API call seen by the front end (status 0 = network error/timeout). */
    httpError(url: string, status: number, durationMs?: number): void;
    /** Sends what is queued now. With `unloading`, uses sendBeacon so it survives the page closing. */
    flush(unloading?: boolean): void;
    private schedule;
}
export declare function initSentinel(opts: BrowserOptions): BrowserReporter;
