"use strict";
// Angular glue without an Angular dependency: SentinelErrorHandler has the
// shape of Angular's ErrorHandler, so it can be provided in its place.
//
//   // app.config.ts
//   import { ErrorHandler } from "@angular/core";
//   import { initSentinel } from "@parkways/sentinel/browser";
//   import { SentinelErrorHandler } from "@parkways/sentinel/angular";
//
//   export const sentinel = initSentinel({ endpoint: "/api/sentinel", appVersion: "1.4.0" });
//   export const appConfig = { providers: [
//     { provide: ErrorHandler, useValue: new SentinelErrorHandler(sentinel) },
//     provideHttpClient(withInterceptors([sentinelHttp])),
//   ] };
//
//   // sentinel-http.ts — failed API calls (needs rxjs, which Angular has)
//   import { HttpInterceptorFn, HttpErrorResponse } from "@angular/common/http";
//   import { tap } from "rxjs";
//   import { reportHttpError } from "@parkways/sentinel/angular";
//   export const sentinelHttp: HttpInterceptorFn = (req, next) => {
//     const t = performance.now();
//     return next(req).pipe(tap({ error: (e) => reportHttpError(sentinel, e, performance.now() - t) }));
//   };
Object.defineProperty(exports, "__esModule", { value: true });
exports.SentinelErrorHandler = void 0;
exports.reportHttpError = reportHttpError;
/** Angular wraps errors (zone rejections, NG0 errors); report the original. */
function unwrap(err) {
    let e = err;
    for (let i = 0; i < 3 && e && typeof e === "object"; i++) {
        if (e.rejection)
            e = e.rejection;
        else if (e.originalError)
            e = e.originalError;
        else
            break;
    }
    return e;
}
class SentinelErrorHandler {
    constructor(reporter, log = true) {
        this.reporter = reporter;
        this.log = log;
    }
    handleError(error) {
        this.reporter.exception(unwrap(error), { event: "ANGULAR_ERROR" });
        // Keep Angular's default behaviour of printing the error.
        if (this.log)
            console.error(error);
    }
}
exports.SentinelErrorHandler = SentinelErrorHandler;
/** Reports an HttpErrorResponse-like object ({ status, url }). */
function reportHttpError(reporter, error, durationMs) {
    const e = error;
    if (!e || typeof e.status !== "number")
        return;
    reporter.httpError(e.url || "", e.status, durationMs);
}
