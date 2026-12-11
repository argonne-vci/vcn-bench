// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F138 — run_manifest.json must record whether the site-limit schedule actually reached the
 * Opti-VGI sidecar.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM bridge.sidecar.test.ts:
 *   That file deliberately aborts startRun early (it omits `model`, so the nominal-voltage
 *   check throws) to keep each case sub-second. The manifest is written at the END of
 *   startRun, so an aborted run produces no manifest and cannot prove anything about this
 *   field. These tests run a scenario to completion on the stub adapter instead.
 *
 * WHY IT DRIVES THE REAL BRIDGE:
 *   The value under test is a guard — `applied` must be reachable ONLY via a real 2xx from a
 *   real HTTP round-trip. Hand-constructing a SiteLimitInjection object and asserting the
 *   manifest carries it would prove nothing about that. So each case stands up an in-process
 *   http server (or points at a refused port) and reads the manifest bridge actually wrote.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import * as http from "http";
import type { AddressInfo } from "net";
import { join } from "path";
import { rmSync, existsSync, readFileSync } from "fs";
import { storage } from "./storage.js";
import * as bridge from "./bridge.js";
import { validateSiteLimitSchedule } from "./bridge.js";
import * as runGuard from "./runGuard.js";

let mockServer: http.Server;
let sidecarUrl: string;
/** Flipped per-test to make the mock sidecar reject the push. */
let sidecarStatus = 200;
/** Every request the mock sidecar saw this test — F142 asserts this stays EMPTY. */
const sidecarRequests: Array<{ method: string; url: string }> = [];

const createdRunDirs: string[] = [];

/**
 * A scenario that RUNS TO COMPLETION: stub adapter, one VCN, empty timeline, and a legal
 * nominal_voltage_v (240 — see VALID_NOMINAL_VOLTAGES in bridge.ts). Completion is the point;
 * without it there is no run_manifest.json to inspect.
 */
function makeCompletingScenarioYaml(
  siteLimitSchedule?: Array<{ offset_s: number; kw: number }>,
): string {
  const lines = [
    "name: site-limit-manifest-test",
    'version: "1.0"',
    "model:",
    "  nominal_voltage_v: 240",
    "vcn_cohort:",
    "  count: 1",
    "timeline: []",
    "adapter:",
    "  type: stub",
    "  options: {}",
  ];
  if (siteLimitSchedule) {
    lines.push("site_limit_schedule:");
    for (const step of siteLimitSchedule) {
      lines.push(`  - offset_s: ${step.offset_s}`);
      lines.push(`    kw: ${step.kw}`);
    }
  }
  return lines.join("\n") + "\n";
}

// A raw IPv4 host — isEc2CsmsUrl() treats this as "EC2", matching every real deployment
// (EC2 hosts in this project have no DNS name). Must NOT be localhost/127.0.0.1: those are
// explicitly excluded (mock CSMS, local dev) regardless of the configured sidecar's own host —
// see the "different host" test below for the actual skip case.
const FAKE_EC2_CSMS_URL = "ws://10.0.0.5:1";

async function runBridgeOnce(yaml: string, csmsUrl = FAKE_EC2_CSMS_URL): Promise<string> {
  const run = await storage.createRun({
    scenarioName: "site-limit-manifest-test",
    vcnCount: 1,
    userId: "test-user-id",
    orgId: "test-org-id",
  });
  createdRunDirs.push(join(process.cwd(), "runs", run.id));
  try {
    await bridge.startRun(run.id, {
      scenarioYaml: yaml,
      scenarioName: "site-limit-manifest-test",
      vcnCount: 1,
      csmsUrl,
    } as Parameters<typeof bridge.startRun>[1]);
  } catch {
    // startRun swallows internally; defensive only
  }
  return run.id;
}

function readManifest(runId: string): Record<string, unknown> {
  const p = join(process.cwd(), "runs", runId, "run_manifest.json");
  expect(existsSync(p), `run_manifest.json must exist for ${runId}`).toBe(true);
  return JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>;
}

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    mockServer = http.createServer((req, res) => {
      req.on("data", () => { /* drain */ });
      req.on("end", () => {
        sidecarRequests.push({ method: req.method ?? "", url: req.url ?? "" });
        res.writeHead(sidecarStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: sidecarStatus < 400 }));
      });
    });
    mockServer.listen(0, "127.0.0.1", () => {
      sidecarUrl = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => { mockServer.close(() => resolve()); });
  const runsRoot = join(process.cwd(), "runs");
  for (const dir of createdRunDirs) {
    expect(dir.startsWith(runsRoot + "/"), `run dir must be inside runs/: ${dir}`).toBe(true);
    const seg = dir.slice(runsRoot.length + 1);
    expect(seg.length > 0 && !seg.includes("/"), `run-id segment: "${seg}"`).toBe(true);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

let savedSidecarEnv: string | undefined;

beforeEach(() => {
  runGuard._reset();
  sidecarStatus = 200;
  sidecarRequests.length = 0;
  savedSidecarEnv = process.env.OPTIVGI_SIDECAR_URL;
  process.env.OPTIVGI_SIDECAR_URL = sidecarUrl;
});

afterEach(() => {
  if (savedSidecarEnv === undefined) delete process.env.OPTIVGI_SIDECAR_URL;
  else process.env.OPTIVGI_SIDECAR_URL = savedSidecarEnv;
});

describe("F138: run_manifest.site_limit_injection", () => {
  it("records applied when the sidecar acknowledges the push", async () => {
    const runId = await runBridgeOnce(
      makeCompletingScenarioYaml([{ offset_s: 0, kw: 100 }, { offset_s: 300, kw: 25 }]),
    );
    const inj = readManifest(runId)["site_limit_injection"] as Record<string, unknown>;
    expect(inj).toBeTruthy();
    expect(inj.status).toBe("applied");
    expect(inj.steps).toBe(2);
    expect(inj.error).toBeNull();
    expect(inj.sidecar_url).toBe(sidecarUrl);
  });

  it("records failed — NOT applied — when the sidecar returns a non-2xx", async () => {
    sidecarStatus = 503;
    const runId = await runBridgeOnce(makeCompletingScenarioYaml([{ offset_s: 0, kw: 25 }]));
    const inj = readManifest(runId)["site_limit_injection"] as Record<string, unknown>;
    expect(inj.status).toBe("failed");
    expect(inj.steps).toBe(1);
    expect(String(inj.error)).toContain("503");
  });

  it("records failed — NOT applied — when the sidecar is unreachable", async () => {
    // Port 1 on loopback refuses; this is the real-world OPTIVGI_SIDECAR_URL-misconfigured
    // case that F138 was filed about (the bridge logs a warning and proceeds).
    process.env.OPTIVGI_SIDECAR_URL = "http://127.0.0.1:1";
    const runId = await runBridgeOnce(makeCompletingScenarioYaml([{ offset_s: 0, kw: 25 }]));
    const inj = readManifest(runId)["site_limit_injection"] as Record<string, unknown>;
    expect(inj.status).toBe("failed");
    expect(inj.error).toBeTruthy();
  });

  it("records not_attempted when the scenario carries no schedule", async () => {
    const runId = await runBridgeOnce(makeCompletingScenarioYaml());
    const inj = readManifest(runId)["site_limit_injection"] as Record<string, unknown>;
    expect(inj.status).toBe("not_attempted");
    expect(inj.steps).toBe(0);
    // Positive control for the F142 test below: a genuine no-schedule run DOES send the
    // clearing DELETE, so `sidecarRequests` demonstrably records DELETEs and the
    // `toHaveLength(0)` assertion there is not vacuous. Phase 45 OPTI-02 added a second,
    // independent clearing DELETE for /vcn_config (this scenario's stub adapter yields no
    // resolvable charge box identities, so that block also has nothing to push).
    expect(sidecarRequests).toEqual([
      { method: "DELETE", url: "/site_limit_schedule" },
      { method: "DELETE", url: "/vcn_config" },
    ]);
  });

  it("skips the dispatch attempt — records not_attempted, no network call — when the CSMS is not EC2", async () => {
    // Point this run's CSMS at a third-party host entirely (DNS name, not a raw IP) — e.g. a
    // deployment where the sidecar is configured for CitrineOS work but this particular run
    // targets an unrelated CSMS (the partner CSMS).
    const runId = await runBridgeOnce(
      makeCompletingScenarioYaml([{ offset_s: 0, kw: 25 }]),
      "ws://ocpp.example-other-csms.test:9000",
    );
    const inj = readManifest(runId)["site_limit_injection"] as Record<string, unknown>;
    expect(inj.status).toBe("not_attempted");
    expect(inj.steps).toBe(1);
    expect(inj.error).toBeNull();
    // No request of any kind reached the sidecar — not even the usual clearing DELETE, since
    // this branch is a schedule-present/skip case, not a no-schedule/clear case.
    expect(sidecarRequests.filter((r) => r.url === "/site_limit_schedule")).toEqual([]);
  });

  it("still attempts dispatch for an EC2 CSMS even when OPTIVGI_SIDECAR_URL is literally 'localhost' (the documented SSH-tunnel setup)", async () => {
    // .env.example's recommended config is an SSH tunnel: OPTIVGI_SIDECAR_URL=
    // http://localhost:5100, reaching the real EC2-hosted sidecar through a forwarded port. A
    // hostname comparison between that and an EC2 CSMS URL would always disagree (the string
    // "localhost" vs. a raw IP) and silently disable dispatch for the one case it must fire for
    // — this is the regression this test pins. Distinct from beforeEach's default sidecarUrl
    // (a bare 127.0.0.1 literal, not the "localhost" hostname .env.example documents).
    const port = new URL(sidecarUrl).port;
    process.env.OPTIVGI_SIDECAR_URL = `http://localhost:${port}`;
    const runId = await runBridgeOnce(
      makeCompletingScenarioYaml([{ offset_s: 0, kw: 25 }]),
      FAKE_EC2_CSMS_URL,
    );
    const inj = readManifest(runId)["site_limit_injection"] as Record<string, unknown>;
    expect(inj.status).toBe("applied");
    expect(sidecarRequests.some((r) => r.url === "/site_limit_schedule")).toBe(true);
  });
});

/**
 * F142 — a malformed `site_limit_schedule` used to fall through the bare `Array.isArray` guard
 * into the no-schedule branch, which records `not_attempted` AND fires the clearing DELETE. A
 * scenario that asked for a cap silently got the cap cleared, logged as a non-event.
 *
 * The unit block below pins the accept/reject boundary directly; the integration test after it
 * proves the throw actually reaches `startRun` and that no DELETE is sent.
 */
describe("F142: validateSiteLimitSchedule", () => {
  it("returns null for absent and for null — no schedule was asked for", () => {
    expect(validateSiteLimitSchedule(undefined)).toBeNull();
    expect(validateSiteLimitSchedule(null)).toBeNull();
  });

  it("returns null for [] — an explicit empty schedule stays a legitimate clear", () => {
    expect(validateSiteLimitSchedule([])).toBeNull();
  });

  it("accepts kw: 0 — full curtailment is an instruction, not a falsy value", () => {
    expect(validateSiteLimitSchedule([{ offset_s: 0, kw: 0 }])).toEqual([{ offset_s: 0, kw: 0 }]);
  });

  it("accepts a well-formed multi-step schedule and normalizes it to offset_s/kw", () => {
    expect(validateSiteLimitSchedule([
      { offset_s: 0, kw: 25, note: "dropped" },
      { offset_s: 600, kw: 100 },
    ])).toEqual([{ offset_s: 0, kw: 25 }, { offset_s: 600, kw: 100 }]);
  });

  it("throws — does NOT silently clear — when the schedule is not a list", () => {
    // The reported case: a YAML mapping instead of a sequence.
    expect(() => validateSiteLimitSchedule({ offset_s: 0, kw: 25 })).toThrow(/not a list/);
    expect(() => validateSiteLimitSchedule("25kW")).toThrow(/not a list/);
    expect(() => validateSiteLimitSchedule(25)).toThrow(/not a list/);
  });

  it("throws on a step that is not an object", () => {
    expect(() => validateSiteLimitSchedule([25])).toThrow(/site_limit_schedule\[0\] must be an object/);
  });

  it("throws on a bad offset_s, naming the index", () => {
    expect(() => validateSiteLimitSchedule([{ offset_s: 0, kw: 1 }, { offset_s: -5, kw: 1 }]))
      .toThrow(/site_limit_schedule\[1\]\.offset_s must be a number >= 0/);
    expect(() => validateSiteLimitSchedule([{ offset_s: "0", kw: 1 }]))
      .toThrow(/offset_s must be a number >= 0/);
  });

  it("throws on a negative or non-numeric kw", () => {
    expect(() => validateSiteLimitSchedule([{ offset_s: 0, kw: -1 }])).toThrow(/kw must be a number >= 0/);
    expect(() => validateSiteLimitSchedule([{ offset_s: 0 }])).toThrow(/kw must be a number >= 0/);
    expect(() => validateSiteLimitSchedule([{ offset_s: 0, kw: NaN }])).toThrow(/kw must be a number >= 0/);
  });
});

describe("F142: malformed schedule reaching startRun", () => {
  it("fails the run and sends NO request to the sidecar", async () => {
    // A YAML mapping under site_limit_schedule — the shape that used to clear the cap.
    const yaml = [
      "name: site-limit-manifest-test",
      'version: "1.0"',
      "model:",
      "  nominal_voltage_v: 240",
      "vcn_cohort:",
      "  count: 1",
      "timeline: []",
      "adapter:",
      "  type: stub",
      "  options: {}",
      "site_limit_schedule:",
      "  offset_s: 0",
      "  kw: 25",
      "",
    ].join("\n");

    const runId = await runBridgeOnce(yaml);

    // The run is marked failed with the operator-facing reason...
    const run = await storage.getRun(runId);
    expect(run?.status).toBe("failed");

    // ...and critically, the sidecar was never touched. Before F142 this scenario sent a
    // DELETE, wiping whatever cap was active.
    expect(sidecarRequests).toHaveLength(0);
  });
});
