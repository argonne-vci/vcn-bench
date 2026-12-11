// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import type { Response } from "express";

/**
 * The one place the `{ error: { code, message } }` envelope is built (F088).
 *
 * It used to be constructed in three unrelated spots — `apiError()` in
 * routes.ts, hand-inlined in auth.ts, hand-inlined in the global handler — so
 * changing the shape meant finding all three.
 *
 * Two entry points, because the call sites genuinely differ:
 *
 *  - `apiError(res, ...)` for a handler that has a `Response` to write.
 *  - `errorBody(...)` for the five `express-rate-limit` `message:` options in
 *    auth.ts, which are plain objects the library serialises itself. There is no
 *    `res` at those sites, so the `res`-taking helper cannot be used.
 *
 * This lives in its own module rather than in routes.ts because routes.ts
 * already imports from auth.ts — importing back the other way would be a cycle.
 */

/** The envelope as a plain object, for callers that serialise it themselves. */
export function errorBody(code: string, message: string, details?: object) {
  return { error: { code, message, ...(details ? { details } : {}) } };
}

/** Write the envelope to a response. The common case. */
export function apiError(
  res: Response,
  status: number,
  code: string,
  message: string,
  details?: object,
): Response {
  return res.status(status).json(errorBody(code, message, details));
}
