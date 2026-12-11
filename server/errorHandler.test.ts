// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { globalErrorHandler } from "./errorHandler.js";

/**
 * F084 — the global handler used to return `err.message` unconditionally, so a
 * 500 leaked filesystem paths, DB driver text and connection strings to the
 * client. These pin the redaction boundary at 500.
 *
 * Real HTTP over an ephemeral port, matching the pattern in auth.test.ts —
 * supertest is not a dependency of this repo and is not worth adding for one file.
 */
describe("globalErrorHandler", () => {
  let server: Server;
  let baseUrl: string;
  /** Swapped per test; the single route below throws whatever this holds. */
  let nextError: unknown;

  beforeAll(async () => {
    const app = express();
    app.get("/boom", (_req, _res, next) => next(nextError));
    app.use(globalErrorHandler);

    const httpServer = createServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
    server = httpServer;
  });

  afterAll(() => { server?.close(); });
  afterEach(() => { vi.restoreAllMocks(); });

  /** Throw `err` from the route and return the parsed response. */
  async function boom(err: unknown) {
    nextError = err;
    const res = await fetch(`${baseUrl}/boom`);
    return { status: res.status, body: await res.json() as { error: { code: string; message: string } } };
  }

  it("redacts the message on a 500 but keeps the envelope", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, body } = await boom(
      new Error("connect ECONNREFUSED 10.0.0.4:5432 (postgres://user:hunter2@db/prod)"),
    );

    expect(status).toBe(500);
    expect(body).toEqual({ error: { code: "INTERNAL_ERROR", message: "Internal Server Error" } });
    // The specific thing this finding is about: no internals in the response body.
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|postgres|hunter2|10\.0\.0\.4/);
  });

  it("still logs the real error for the operator", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const leaky = new Error("secret internal detail");
    await boom(leaky);

    // Redacting the response must not also blind the logs.
    expect(spy).toHaveBeenCalledWith(leaky);
  });

  it("passes a 4xx message through — those are ours to phrase", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, body } = await boom(
      Object.assign(new Error("scenario yaml is malformed"), { status: 400 }),
    );

    expect(status).toBe(400);
    expect(body.error.message).toBe("scenario yaml is malformed");
  });

  it("redacts anything at or above 500, not just a bare 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, body } = await boom(
      Object.assign(new Error("upstream said no"), { statusCode: 503 }),
    );

    expect(status).toBe(503);
    expect(body.error.message).toBe("Internal Server Error");
  });

  it("defaults to 500 when the error carries no status", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, body } = await boom(new Error("no status here"));

    expect(status).toBe(500);
    expect(body.error.message).toBe("Internal Server Error");
  });

  it("survives a thrown non-Error without crashing the handler", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Route code can `throw "string"`; the handler must not read .status off it blindly.
    const { status, body } = await boom("just a string");

    expect(status).toBe(500);
    expect(body).toEqual({ error: { code: "INTERNAL_ERROR", message: "Internal Server Error" } });
  });
});
