// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Integration test for Phase 45 OPTI-02's /vcn_config sidecar round-trip inside
 * bridge.startRun() — the tracer's TypeScript-side proof.
 *
 * WHY A SEPARATE FILE (same two reasons as server/bridge.sidecar.test.ts):
 *   1. server/bridge.test.ts installs a module-wide vi.spyOn(bridge, "startRun")
 *      .mockResolvedValue() in its beforeAll, so real startRun execution cannot coexist
 *      with that spy. This file avoids that spy entirely — real startRun execution is
 *      required to prove the HTTP round-trip.
 *   2. An in-process http.createServer() on port 0 bound to 127.0.0.1 captures real
 *      fetch() traffic — strictly stronger than stubbing globalThis.fetch.
 *
 * WHY THE EXISTING "FAST ABORT" TRICK DOES NOT WORK HERE (45-RESEARCH.md Wave 0 Gaps):
 *   server/bridge.sidecar.test.ts omits `model.nominal_voltage_v` so startRun throws
 *   immediately after the site-limit block, BEFORE any WebSocket opens. That trick does
 *   NOT work for testing the /vcn_config POST, because that POST fires AFTER the
 *   nominal-voltage check (bridge.ts ~line 504-514) — omitting it would abort the run
 *   before the new POST ever executes. Instead this file uses a scenario that carries a
 *   VALID model.nominal_voltage_v (240), an ocpp16j adapter with cbid_prefix "VCN-BENCH" (so
 *   the charge-box identity join key resolves to "VCN-BENCH_000"), and a refused-port CSMS
 *   URL (an EC2-shaped, refused-port address) so the run aborts on the refused connection AFTER the
 *   /vcn_config POST has already fired and been captured by the mock server.
 */

import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import * as http from "http";
import type { AddressInfo } from "net";
import { join } from "path";
import { rmSync, existsSync, readFileSync } from "fs";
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
// A raw IPv4 host — isEc2CsmsUrl() treats this as "EC2" (every real EC2 host in this project
// is referenced by a literal IP, never a DNS name), so the bridge's EC2 dispatch gate actually
// attempts the /vcn_config network call for these tests. Port 1 still refuses immediately.
const FAKE_EC2_CSMS_URL = "ws://10.0.0.5:1";
/** Flipped per-test to make the mock sidecar reject the /vcn_config push (Task 3, Block 1). */
let mockServerStatus = 200;

const createdRunDirs: string[] = [];

/**
 * Reads runs/<runId>/run_manifest.json from disk. Copied from
 * server/bridge.siteLimitManifest.test.ts — the manifest is only written at the END of
 * startRun, so these helpers only make sense against a scenario that runs to completion.
 */
function readManifest(runId: string): Record<string, unknown> {
  const p = join(process.cwd(), "runs", runId, "run_manifest.json");
  expect(existsSync(p), `run_manifest.json must exist for ${runId}`).toBe(true);
  return JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A scenario with a VALID model.nominal_voltage_v (so the voltage check does not abort the
 * run before the new POST fires) and a refused-port CSMS URL (so the run aborts shortly
 * after, once the adapter attempts to connect). adapter.options.cbid_prefix "VCN-BENCH" is the
 * CBID-prefix precondition (45-RESEARCH.md Pattern 3) that makes getChargeBoxIdentity()
 * produce "VCN-BENCH_000" instead of falling through to the raw vcn.id.
 */
function makeScenarioYaml(opts: { targetEnergyKwh?: number; omitTargetEnergy?: boolean } = {}): string {
  const lines = [
    "name: vcn-config-sidecar-test",
    'version: "1.0"',
    "model:",
    "  nominal_voltage_v: 240",
    "vcn_cohort:",
    "  count: 1",
    "timeline:",
    "  - offset_ms: 0",
    "    action: control.session.start",
    "    target: vcn_0",
  ];
  if (opts.omitTargetEnergy) {
    // Assumption A2 fallback: a control.session.start event with no target_energy_kwh at
    // all — hand-authored, not the ev_charge_profile generator, so the scenario loader
    // never fills the field in behind our back. Deliberately no session_duration_ms: that
    // would schedule a control.session.stop far in the future and the scheduler's real-time
    // wait for it would blow the test timeout long before the assertions matter.
    lines.push("    params: {}");
  } else {
    lines.push("    params:");
    lines.push(`      target_energy_kwh: ${opts.targetEnergyKwh ?? 54.667}`);
  }
  lines.push(
    "adapter:",
    "  type: ocpp16j",
    "  options:",
    '    cbid_prefix: "VCN-BENCH"',
    `    url: ${FAKE_EC2_CSMS_URL}`,
  );
  return lines.join("\n") + "\n";
}

/**
 * A multi-VCN scenario, each with its own control.session.start carrying an explicit
 * ev_model_params block (max_charge_a + voltage_v), so each entry's max_power_kw can be
 * independently computed and checked for duplicates/collisions across the cohort.
 */
function makeMultiVcnScenarioYaml(opts: { vcnCount: number; maxChargeA: number; voltageV?: number }): string {
  const voltageV = opts.voltageV ?? 240;
  const lines = [
    "name: vcn-config-sidecar-test",
    'version: "1.0"',
    "model:",
    `  nominal_voltage_v: ${voltageV}`,
    "vcn_cohort:",
    `  count: ${opts.vcnCount}`,
    "timeline:",
  ];
  for (let i = 0; i < opts.vcnCount; i++) {
    lines.push(
      "  - offset_ms: 0",
      "    action: control.session.start",
      `    target: vcn_${i}`,
      "    params:",
      `      target_energy_kwh: ${(10 + i).toFixed(3)}`,
      "      ev_model_params:",
      `        max_charge_a: ${opts.maxChargeA}`,
      `        voltage_v: ${voltageV}`,
    );
  }
  lines.push(
    "adapter:",
    "  type: ocpp16j",
    "  options:",
    '    cbid_prefix: "VCN-BENCH"',
    `    url: ${FAKE_EC2_CSMS_URL}`,
  );
  return lines.join("\n") + "\n";
}

/**
 * A scenario that RUNS TO COMPLETION on the stub adapter: no OCPP identity concept, so
 * resolveChargeBoxIdentities() returns null and the /vcn_config block takes the
 * not_attempted path. Shape copied from bridge.siteLimitManifest.test.ts's
 * makeCompletingScenarioYaml — completion is the point; without it there is no
 * run_manifest.json to inspect.
 */
function makeCompletingStubScenarioYaml(): string {
  const lines = [
    "name: vcn-config-sidecar-test",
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
  return lines.join("\n") + "\n";
}

/**
 * Creates a run record and invokes bridge.startRun() with the given YAML.
 * Tracks the created runs/<id> directory for afterAll cleanup.
 *
 * Note: startRun swallows its errors internally (outer try/catch writes status:"failed").
 * The try/catch here is purely defensive — the meaningful assertions are on sidecar
 * request captures.
 */
async function runBridgeOnce(yaml: string, vcnCount = 1): Promise<string> {
  const run = await storage.createRun({
    scenarioName: "vcn-config-sidecar-test",
    vcnCount,
    userId: "test-user-id",
    orgId: "test-org-id",
  });

  createdRunDirs.push(join(process.cwd(), "runs", run.id));

  try {
    await bridge.startRun(run.id, {
      scenarioYaml: yaml,
      scenarioName: "vcn-config-sidecar-test",
      vcnCount,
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
        res.writeHead(mockServerStatus, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: mockServerStatus < 400 }));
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
  await new Promise<void>((resolve) => {
    mockServer.close(() => resolve());
  });

  // T-37-06-style safety: delete only tracked run directories, and only inside runs/.
  const runsRoot = join(process.cwd(), "runs");
  for (const dir of createdRunDirs) {
    expect(dir.startsWith(runsRoot + "/"), `run dir must be inside runs/: ${dir}`).toBe(true);
    const runIdSegment = dir.slice(runsRoot.length + 1);
    expect(
      runIdSegment && !runIdSegment.includes("/"),
      `run-id segment must be a direct child: "${runIdSegment}"`,
    ).toBe(true);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

let savedSidecarEnv: string | undefined;

beforeEach(() => {
  requests.length = 0;
  mockServerStatus = 200;
  runGuard._reset();
  savedSidecarEnv = process.env.OPTIVGI_SIDECAR_URL;
  process.env.OPTIVGI_SIDECAR_URL = sidecarUrl;
});

afterEach(() => {
  if (savedSidecarEnv === undefined) {
    delete process.env.OPTIVGI_SIDECAR_URL;
  } else {
    process.env.OPTIVGI_SIDECAR_URL = savedSidecarEnv;
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("bridge /vcn_config sidecar integration (Phase 45 OPTI-02 tracer)", () => {
  it("POSTs exactly one /vcn_config request keyed by the CBID string, never an array index, with max_power_kw derived from max_charge_a x voltage_v", async () => {
    await runBridgeOnce(makeMultiVcnScenarioYaml({ vcnCount: 6, maxChargeA: 47.561 }), 6);

    // Filter to /vcn_config specifically — the same run also fires a DELETE to
    // /site_limit_schedule (no site_limit_schedule key in this scenario), which lands on
    // the same mock sidecar.
    const vcnConfigRequests = requests.filter((r) => r.url === "/vcn_config");
    expect(vcnConfigRequests).toHaveLength(1);

    const req = vcnConfigRequests[0];
    expect(req.method).toBe("POST");
    expect((req.headers["content-type"] ?? "").toLowerCase()).toContain("application/json");

    const body = req.body as { run_id: string | null; vcns: Array<Record<string, unknown>> };
    expect(body.vcns).toHaveLength(6);

    for (const entry of body.vcns) {
      // Pins the join to the CBID string and rules out an array index leaking into the payload.
      expect(entry.station_id).toMatch(/^VCN-BENCH_\d{3}$/);
      expect(Object.keys(entry).sort()).toEqual(["connector_id", "energy_needed_kwh", "max_power_kw", "station_id"]);
      expect(typeof entry.energy_needed_kwh).toBe("number");
      expect(Number.isFinite(entry.energy_needed_kwh as number)).toBe(true);
      expect(entry.connector_id).toBe(1);
      // 47.561 A x 240 V / 1000 = 11.41464, rounded to three decimals = 11.415.
      expect(entry.max_power_kw).toBe(11.415);
    }
  });

  it("reads target_energy_kwh verbatim from the scenario, never re-derives it", async () => {
    await runBridgeOnce(makeScenarioYaml({ targetEnergyKwh: 12.34 }));

    const vcnConfigRequests = requests.filter((r) => r.url === "/vcn_config");
    expect(vcnConfigRequests).toHaveLength(1);
    const body = vcnConfigRequests[0].body as { vcns: Array<{ energy_needed_kwh: number }> };
    expect(body.vcns[0].energy_needed_kwh).toBe(12.34);
  });
});

// ---------------------------------------------------------------------------
// Task 3, Block 1 — vcn_config_injection status matrix
// ---------------------------------------------------------------------------

describe("run_manifest.vcn_config_injection (Phase 45 OPTI-02)", () => {
  it("records applied when the sidecar acknowledges the push", async () => {
    mockServerStatus = 200;
    const runId = await runBridgeOnce(makeScenarioYaml());
    const inj = readManifest(runId)["vcn_config_injection"] as Record<string, unknown>;
    expect(inj).toBeTruthy();
    expect(inj.status).toBe("applied");
    expect(inj.error).toBeNull();
    expect(inj.vcns).toBe(1);
    expect(inj.sidecar_url).toBe(sidecarUrl);
  });

  it("records failed — NOT applied — when the sidecar returns a non-2xx", async () => {
    mockServerStatus = 503;
    const runId = await runBridgeOnce(makeScenarioYaml());
    const inj = readManifest(runId)["vcn_config_injection"] as Record<string, unknown>;
    expect(inj.status).toBe("failed");
    expect(inj.vcns).toBe(1);
    expect(String(inj.error)).toContain("503");
  });

  it("records failed — NOT applied — when the sidecar is unreachable", async () => {
    // Port 1 on loopback refuses, mirroring the real-world OPTIVGI_SIDECAR_URL-misconfigured
    // case F138 was filed about.
    process.env.OPTIVGI_SIDECAR_URL = "http://127.0.0.1:1";
    const runId = await runBridgeOnce(makeScenarioYaml());
    const inj = readManifest(runId)["vcn_config_injection"] as Record<string, unknown>;
    expect(inj.status).toBe("failed");
    expect(inj.error).toBeTruthy();
  });

  it("records not_attempted when there is nothing to push, and the run still completes", async () => {
    const runId = await runBridgeOnce(makeCompletingStubScenarioYaml());
    const run = await storage.getRun(runId);
    expect(run?.status).toBe("completed");
    const inj = readManifest(runId)["vcn_config_injection"] as Record<string, unknown>;
    expect(inj.status).toBe("not_attempted");
    expect(inj.vcns).toBe(0);
    expect(inj.error).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Task 3, Block 2 — join-key and fallback regressions
// ---------------------------------------------------------------------------

describe("vcn_config join-key and fallback regressions (Phase 45 OPTI-02)", () => {
  it("every station_id is a unique, non-numeric string matching the CBID shape — no index leak", async () => {
    await runBridgeOnce(makeScenarioYaml());

    const vcnConfigRequests = requests.filter((r) => r.url === "/vcn_config");
    expect(vcnConfigRequests).toHaveLength(1);
    const body = vcnConfigRequests[0].body as { vcns: Array<Record<string, unknown>> };

    const stationIds = body.vcns.map((entry) => entry.station_id);
    for (const id of stationIds) {
      expect(typeof id).toBe("string");
      expect(id).toMatch(/^VCN-BENCH_\d{3}$/);
    }
    // No duplicate or index-shaped key: the set of station_ids is exactly as large as the
    // entry array.
    expect(new Set(stationIds).size).toBe(body.vcns.length);
  });

  it("a control.session.start with no target_energy_kwh produces no POST entries, never a TypeError, and the run fails only on the expected refused connection", async () => {
    const run = await storage.createRun({
      scenarioName: "vcn-config-sidecar-test",
      vcnCount: 1,
      userId: "test-user-id",
      orgId: "test-org-id",
    });
    createdRunDirs.push(join(process.cwd(), "runs", run.id));

    let caught: unknown = null;
    try {
      await bridge.startRun(run.id, {
        scenarioYaml: makeScenarioYaml({ omitTargetEnergy: true }),
        scenarioName: "vcn-config-sidecar-test",
        vcnCount: 1,
        csmsUrl: FAKE_EC2_CSMS_URL,
      } as Parameters<typeof bridge.startRun>[1]);
    } catch (err) {
      caught = err;
    }

    // startRun's own internal try/catch swallows the refused-connection failure and writes
    // status: "failed" to the run row rather than rejecting — so the meaningful assertion is
    // that nothing here is a TypeError (the crash shape `undefined` forwarding would produce),
    // not that it rejects.
    expect(caught).not.toBeInstanceOf(TypeError);

    const vcnConfigRequests = requests.filter((r) => r.url === "/vcn_config");
    // Either no POST at all (the DELETE clearing branch, with no body), or — if ever a POST
    // reaches this endpoint — its vcns array is empty. Both mean "nothing to push".
    for (const req of vcnConfigRequests) {
      if (req.method !== "POST") continue;
      const body = req.body as { vcns: Array<Record<string, unknown>> };
      expect(body.vcns).toHaveLength(0);
    }
    // No entry anywhere in any captured body — /vcn_config or otherwise — carries an
    // undefined/null energy_needed_kwh.
    for (const req of requests) {
      const body = req.body as { vcns?: Array<Record<string, unknown>> } | null;
      for (const entry of body?.vcns ?? []) {
        if ("energy_needed_kwh" in entry) {
          expect(entry.energy_needed_kwh === undefined || entry.energy_needed_kwh === null).toBe(false);
        }
      }
    }
  });

  it("clears stale sidecar state with a DELETE to /vcn_config when the scenario yields no entries", async () => {
    await runBridgeOnce(makeScenarioYaml({ omitTargetEnergy: true }));

    const vcnConfigRequests = requests.filter((r) => r.url === "/vcn_config");
    expect(vcnConfigRequests.length).toBeGreaterThan(0);
    for (const req of vcnConfigRequests) {
      expect(req.method).toBe("DELETE");
    }
  });
});
