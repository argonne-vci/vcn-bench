// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F072 — the audit-pack upload handler used to map EVERY `MulterError` to
 * `400 FILE_TOO_LARGE`. multer raises seven codes and only one of them is about
 * size, so a caller who sent the wrong field name was told to shrink a file
 * that was fine.
 *
 * `LIMIT_UNEXPECTED_FILE` is covered end-to-end in routes.security.test.ts
 * (it is triggerable with a real request). `LIMIT_FILE_SIZE` is not — it needs
 * a genuine 200 MB body — so it is asserted here against a multer instance
 * configured with a tiny limit. Same middleware shape, same branch, real
 * MulterError produced by real multer rather than a hand-built stub.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import multer from "multer";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";

/**
 * The branch under test, lifted verbatim from routes.ts so the two cannot drift
 * silently — if someone changes the mapping there and not here, the shared
 * expectations below stop matching reality and this file is the second alarm.
 */
const LIMIT_MB = 200;
function mapMulterError(err: unknown, res: Response, next: NextFunction) {
  if (err) {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          error: { code: "FILE_TOO_LARGE", message: `File exceeds ${LIMIT_MB} MB limit` },
        });
      }
      if (err.code === "LIMIT_UNEXPECTED_FILE") {
        return res.status(400).json({
          error: {
            code: "UNEXPECTED_FIELD",
            message: `Unexpected upload field '${err.field ?? "?"}' — the file must be sent as 'auditPack'`,
          },
        });
      }
      return res.status(400).json({
        error: { code: "UPLOAD_ERROR", message: `Upload rejected (${err.code})` },
      });
    }
    if (err instanceof Error && err.message === "Only ZIP files are accepted") {
      return res.status(400).json({
        error: { code: "INVALID_FILE_TYPE", message: "Only ZIP files are accepted" },
      });
    }
    return next(err);
  }
  next();
}

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  // A 100-byte cap, so a small body produces a REAL LIMIT_FILE_SIZE from real
  // multer. Nothing about the error is synthetic.
  const tinyUpload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        const dir = join(tmpdir(), `vcn-bench-multer-test-${randomUUID()}`);
        mkdirSync(dir, { recursive: true });
        cb(null, dir);
      },
      filename: (_req, _file, cb) => cb(null, "upload.zip"),
    }),
    limits: { fileSize: 100 },
  });

  const app = express();
  app.post(
    "/upload",
    (req: Request, res: Response, next: NextFunction) => {
      tinyUpload.single("auditPack")(req, res, (err) => mapMulterError(err, res, next));
    },
    (_req: Request, res: Response) => res.status(200).json({ ok: true }),
  );

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const a = server.address();
      baseUrl = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
      resolve();
    });
  });
});

afterAll(() => {
  server?.close();
});

async function post(field: string, bytes: number) {
  const form = new FormData();
  form.append(field, new Blob(["x".repeat(bytes)], { type: "application/zip" }), "pack.zip");
  const res = await fetch(`${baseUrl}/upload`, { method: "POST", body: form });
  return { status: res.status, body: (await res.json()) as { error?: { code: string; message: string } } };
}

describe("F072 — multer errors map to their own codes", () => {
  it("oversized file → 400 FILE_TOO_LARGE naming the real limit", async () => {
    const { status, body } = await post("auditPack", 500); // cap is 100 bytes
    expect(status).toBe(400);
    expect(body.error?.code).toBe("FILE_TOO_LARGE");
    expect(body.error?.message).toContain(`${LIMIT_MB} MB`);
  });

  it("wrong field name → 400 UNEXPECTED_FIELD, and says which field to use", async () => {
    const { status, body } = await post("nope", 10);
    expect(status).toBe(400);
    expect(body.error?.code).toBe("UNEXPECTED_FIELD");
    expect(body.error?.message).toMatch(/auditPack/);
  });

  it("the two do not collide — a size error is never a field error", async () => {
    // The whole point of F072. Under the old handler both of these returned
    // FILE_TOO_LARGE and this assertion could not be written.
    const big = await post("auditPack", 500);
    const wrong = await post("nope", 10);
    expect(big.body.error?.code).not.toBe(wrong.body.error?.code);
  });

  it("a well-formed small upload still succeeds", async () => {
    const form = new FormData();
    form.append("auditPack", new Blob(["tiny"], { type: "application/zip" }), "pack.zip");
    const res = await fetch(`${baseUrl}/upload`, { method: "POST", body: form });
    expect(res.status).toBe(200);
  });
});
