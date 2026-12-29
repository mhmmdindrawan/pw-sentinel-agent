import type { BrowserReporter } from "./browser.js";
export declare class SentinelErrorHandler {
    private readonly reporter;
    private readonly log;
    constructor(reporter: BrowserReporter, log?: boolean);
    handleError(error: unknown): void;
}
/** Reports an HttpErrorResponse-like object ({ status, url }). */
export declare function reportHttpError(reporter: BrowserReporter, error: unknown, durationMs?: number): void;
