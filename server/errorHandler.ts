// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import type { Request, Response, NextFunction } from "express";
import { errorBody } from "./apiError.js";

/**
 * Global Express error handler (F084).
 *
 * Its own module rather than an inline `app.use` in index.ts so it can be
 * tested — importing index.ts boots a real HTTP server, so the handler had no
 * coverage at all while it lived there.
 *
 * Two things this fixes, both from F084:
 *
 *  1. **Registration order.** index.ts registers this AFTER `serveStatic` /
 *     `setupVite`. Express runs error middleware in registration order, so
 *     while it sat above the catch-all, anything thrown inside
 *     `vite.middlewares` never reached it and the client got Express's default
 *     HTML error page instead of the `{ error: { code, message } }` envelope
 *     every other route returns.
 *  2. **Message leakage.** `err.message` on a 5xx is an internal detail —
 *     filesystem paths, DB driver text, connection strings. Only 4xx messages
 *     are ours to phrase and safe to return.
 *
 * The 5xx redaction is gated on the error class, NOT on `NODE_ENV`. A
 * deployment that forgets to set NODE_ENV should not silently start leaking
 * stack detail — that is exactly the gap F075 documents for the auth secrets.
 */

/** Express error middleware. Keep the 4-arg shape; Express detects it by arity. */
export function globalErrorHandler(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Express hands us `any`; narrowing happens below.
  err: any,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const status = err?.status || err?.statusCode || 500;

  // The real message always reaches the operator, just not the client.
  console.error(err);

  const message =
    status >= 500 ? "Internal Server Error" : err?.message || "Internal Server Error";

  res.status(status).json(errorBody("INTERNAL_ERROR", message));
}
