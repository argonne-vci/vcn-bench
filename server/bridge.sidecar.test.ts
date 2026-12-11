// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Integration tests for the Opti-VGI site-limit sidecar round-trip inside bridge.startRun().
 *
 * WHY A SEPARATE FILE (D-07):
 *   server/bridge.test.ts installs a module-wide vi.spyOn(bridge, "startRun").mockResolvedValue()
 *   in its beforeAll, so real startRun execution cannot coexist with that spy. This file avoids
 *   that spy entirely — real startRun execution is required to prove the HTTP round-trip.
 *
 * MOCK SIDECAR (D-08):
 *   An in-process http.createServer() on port 0 bound to 127.0.0.1 captures real fetch() traffic.
 *   This is strictly stronger than stubbing globalThis.fetch — it exercises the real request
 *   serialization, headers, and abort signal.
 *
 * FAST ABORT MECHANISM:
 *   The test scenario omits the `model` block. At bridge.ts ~line 339, model.nominal_voltage_v
 *   is required and must be one of 120, 208, 240, 277, 480; otherwise startRun throws immediately
 *   after the sidecar block, before any WebSocket is opened. This makes each test sub-second.
 *   A refused-port, EC2-shaped adapter URL (ws://10.0.0.5:1 — a raw IPv4 host, so the
 *   bridge's EC2 dispatch gate still attempts the sidecar call) serves as a secondary abort
 *   guard (D-09).
 */

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import * as http from "http";
import type { AddressInfo } from "net";
import { join } from "path";
import { rmSync, existsSync } from "fs";
import { storage } from "./storage.js";
import * as bridge from "./bridge.js";
import * as runGuard from "./runGuard.js";

// ---------------------------------------------------------------------------
// Module-scoped mock sidecar state
// ---------------------------------------------------------------------------

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

const requests: CapturedRequest[] = [];
let mockServer: http.Server;
let sidecarUrl: string;

// Track run directories created during tests for cleanup
const createdRunDirs: string[] = [];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// A raw IPv4 host — isEc2CsmsUrl() treats this as "EC2" (every real EC2 host in this
// project is referenced by a literal IP, never a DNS name), so the sidecar dispatch gate
// in bridge.ts actually attempts the network call for these tests. Port 1 still refuses
// immediately, matching the original "refused-port adapter URL" guard.
const FAKE_EC2_CSMS_URL = "ws://10.0.0.5:1";

/**
 * Builds a minimal scenario YAML that passes validateScenario but aborts startRun
 * immediately after the sidecar block because model.nominal_voltage_v is absent.
 *
 * D-09: adapter.options.url points at an EC2-shaped refused port as a secondary
 * abort guard in case the voltage check is ever relaxed.
 */
function makeScenarioYaml(opts: {
  siteLimitSchedule?: Array<{ offset_s: number; kw: number }>;
}): string {
  const lines = [
    "name: sidecar-test",
    'version: "1.0"',
    "vcn_cohort:",
    "  count: 1",
    "timeline: []",
    "adapter:",
    "  type: ocpp16j",
    "  options:",
    `    url: ${FAKE_EC2_CSMS_URL}`,
  ];

  if (opts.siteLimitSchedule !== undefined) {
    if (opts.siteLimitSchedule.length === 0) {
      // Emit explicit empty-array YAML so the parser sees [] not null.
      lines.push("site_limit_schedule: []");
    } else {
      lines.push("site_limit_schedule:");
      for (const step of opts.siteLimitSchedule) {
        lines.push(`  - offset_s: ${step.offset_s}`);
        lines.push(`    kw: ${step.kw}`);
      }
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Creates a run record and invokes bridge.startRun() with the given YAML.
 * Tracks the created runs/<id> directory for afterAll cleanup.
 * Returns the run ID so callers can inspect final status via storage.getRun().
 *
 * Note: startRun swallows its errors internally (outer try/catch writes status:"failed").
 * The try/catch here is purely defensive — the meaningful assertions are on sidecar
 * request captures and console spies.
 */
async function runBridgeOnce(yaml: string): Promise<string> {
  // MemStorage.createRun does not validate FK references — literal strings are fine.
  const run = await storage.createRun({
    scenarioName: "sidecar-test",
    vcnCount: 1,
    userId: "test-user-id",
    orgId: "test-org-id",
  });

  // Track directory for cleanup (T-37-06: safety assertion in afterAll)
  createdRunDirs.push(join(process.cwd(), "runs", run.id));

  try {
    await bridge.startRun(run.id, {
      scenarioYaml: yaml,
      scenarioName: "sidecar-test",
      vcnCount: 1,
      csmsUrl: FAKE_EC2_CSMS_URL,
    } as Parameters<typeof bridge.startRun>[1]);
  } catch {
    // startRun swallows internally; defensive catch only
  }

  return run.id;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

beforeAll(async () => {
  // Stand up the mock sidecar on a loopback ephemeral port
  await new Promise<void>((resolve) => {
    mockServer = http.createServer((req, res) => {
      let rawBody = "";
      req.on("data", (chunk: Buffer | string) => {
        rawBody += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
      });
      req.on("end", () => {
        let parsedBody: unknown = null;
        if (rawBody.length > 0) {
          try {
            parsedBody = JSON.parse(rawBody);
          } catch {
            parsedBody = rawBody;
          }
        }
        requests.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: parsedBody,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    mockServer.listen(0, "127.0.0.1", () => {
      const addr = mockServer.address() as AddressInfo;
      sidecarUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  // Close mock server
  await new Promise<void>((resolve) => {
    mockServer.close(() => resolve());
  });

  // T-37-06: Delete only tracked run directories.
  // Assert each path starts with join(process.cwd(), "runs") and has a non-empty
  // run-id segment before rmSync. Never delete the runs/ root.
  const runsRoot = join(process.cwd(), "runs");
  for (const dir of createdRunDirs) {
    // Safety: path must be inside the runs/ directory, not the root itself
    expect(dir.startsWith(runsRoot + "/"), `run dir must be inside runs/: ${dir}`).toBe(true);
    const runIdSegment = dir.slice(runsRoot.length + 1);
    expect(runIdSegment && !runIdSegment.includes("/"), `run-id segment must be a direct child: "${runIdSegment}"`).toBe(true);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// Saved env var for OPTIVGI_SIDECAR_URL restore in afterEach
let savedSidecarEnv: string | undefined;

beforeEach(() => {
  // Reset request log
  requests.length = 0;

  // Reset run guard between tests (matches pattern from server/bridge.test.ts)
  runGuard._reset();

  // Point bridge at our mock sidecar
  savedSidecarEnv = process.env.OPTIVGI_SIDECAR_URL;
  process.env.OPTIVGI_SIDECAR_URL = sidecarUrl;
});

afterEach(() => {
  // Restore original env var
  if (savedSidecarEnv === undefined) {
    delete process.env.OPTIVGI_SIDECAR_URL;
  } else {
    process.env.OPTIVGI_SIDECAR_URL = savedSidecarEnv;
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("bridge sidecar site_limit_schedule integration", () => {
  it("Test 1 (D-10 case 1): POSTs the 3-step schedule with correct body and ISO run_start_utc", async () => {
    const schedule = [
      { offset_s: 0, kw: 100 },
      { offset_s: 300, kw: 30 },
      { offset_s: 600, kw: 100 },
    ];

    await runBridgeOnce(makeScenarioYaml({ siteLimitSchedule: schedule }));

    // Exactly one request captured
    expect(requests).toHaveLength(1);
    const req = requests[0];

    // Method and endpoint
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/site_limit_schedule");

    // Content-Type header
    expect((req.headers["content-type"] ?? "").toLowerCase()).toContain(
      "application/json",
    );

    // Body: schedule preserved
    const body = req.body as { run_start_utc: string; schedule: unknown[] };
    expect(body.schedule).toEqual(schedule);

    // Body: run_start_utc is a valid ISO date string
    expect(typeof body.run_start_utc).toBe("string");
    expect(Number.isNaN(Date.parse(body.run_start_utc))).toBe(false);

    // No DELETE request
    expect(requests.filter((r) => r.method === "DELETE")).toHaveLength(0);
  });

  it("Test 2a (D-10 case 2, SC4): DELETEs stale schedule when scenario has no site_limit_schedule key", async () => {
    // No siteLimitSchedule key in the YAML at all
    await runBridgeOnce(makeScenarioYaml({}));

    // Exactly one request captured
    expect(requests).toHaveLength(1);
    const req = requests[0];

    expect(req.method).toBe("DELETE");
    expect(req.url).toBe("/site_limit_schedule");

    // No POST request
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it("Test 2b (D-10 case 2 edge case): DELETEs stale schedule when site_limit_schedule is an empty array", async () => {
    // site_limit_schedule: [] — guard is `Array.isArray(x) && x.length > 0`
    await runBridgeOnce(makeScenarioYaml({ siteLimitSchedule: [] }));

    // Exactly one request captured
    expect(requests).toHaveLength(1);
    const req = requests[0];

    expect(req.method).toBe("DELETE");
    expect(req.url).toBe("/site_limit_schedule");

    expect(requests.filter((r) => r.method === "POST")).toHaveLength(0);
  });

  it("Test 3 (D-10 case 3): sidecar offline — produces grep-able warn log and does not abort startRun", async () => {
    // Override to a refused port — refuses immediately on Linux (no 3s timeout hang)
    process.env.OPTIVGI_SIDECAR_URL = "http://127.0.0.1:1";

    // Collect warn calls via the implementation so we can inspect them after restore.
    // IMPORTANT: assertions run BEFORE mockRestore() so the spy history is intact.
    const capturedWarns: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      capturedWarns.push(String(args[0]));
    });

    // Schedule is non-empty so the POST (console.warn) branch runs, not DELETE (console.log)
    const runId = await runBridgeOnce(
      makeScenarioYaml({ siteLimitSchedule: [{ offset_s: 0, kw: 50 }] }),
    );

    // runBridgeOnce resolved — sidecar failure must not propagate out of startRun

    // console.warn must have been called with the grep-able operator message.
    // Assertions happen here with the spy still active (before mockRestore clears history).
    expect(warnSpy).toHaveBeenCalled();
    const injectionFailMsg = capturedWarns.find((msg) =>
      msg.includes("[bridge] site-limit schedule injection failed:"),
    );
    expect(injectionFailMsg).toBeDefined();

    // The warn argument must contain both the sidecar URL and the operator hint
    expect(injectionFailMsg).toContain("127.0.0.1:1");
    expect(injectionFailMsg).toContain("DR schedule NOT applied");

    // Restore the spy now that assertions are done
    warnSpy.mockRestore();

    // Nothing reached the mock sidecar
    expect(requests).toHaveLength(0);

    // The run record must reach a terminal status (failed — from missing model.nominal_voltage_v)
    // confirming that startRun completed its own error path (the sidecar failure did NOT
    // short-circuit the run lifecycle).
    const finalRun = await storage.getRun(runId);
    expect(finalRun).toBeDefined();
    expect(finalRun?.status).toBe("failed");
  });
});
