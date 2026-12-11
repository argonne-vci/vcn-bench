// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 17 LOCAL-01 Wave-0 static gate: validates the docker-compose overlay
// shape and its merge with the base CitrineOS compose without standing up Docker.
//
// References:
//   - .planning/phases/17-local-opti-vgi-smoke-test/17-VALIDATION.md §Wave 0 Requirements
//   - 17-01 Task 2 <behavior> block (4 tests).
//
// Test 3 (docker compose config -q merge check) is gated on the
// DOCKER_AVAILABLE=1 env so CI without Docker stays green.

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";

const ROOT = resolve(__dirname, "../..");
const BASE_PATH = resolve(ROOT, "tools/internal/docker-compose.citrineos.yml");
const OVERLAY_PATH = resolve(ROOT, "tools/internal/docker-compose.optivgi-overlay.yml");
const EC2_HARDENING_PATH = resolve(ROOT, "tools/internal/docker-compose.ec2-hardening.yml");
const EC2_RABBITMQ_CONF_PATH = resolve(ROOT, "tools/internal/ec2-rabbitmq.conf");
const BASE_SERVICES = [
  "citrineos",
  "postgresql",
  "rabbitmq",
  "graphql-engine",
  "operator-ui",
];
// REQUIRED net-new services owned by the overlay (D-02).
// The overlay MAY ALSO contain profile-only overrides of base services
// (D-02a evolution landed in 17-02 fix-forward; see 17-02-SUMMARY.md
// deviation #4 for rationale). Any such extra entry MUST be a base-service
// name AND have `profiles:` as its ONLY sub-key — no shadowing of base
// config (image, command, environment, ports, depends_on, etc.).
const OVERLAY_SERVICES = [
  "minio",
  "minio-init",
  "hasura-init",
  "simulator",
  "opti-vgi",
  "optivgi-sidecar",
];

function loadYaml(path: string): Record<string, unknown> {
  expect(existsSync(path), `file should exist: ${path}`).toBe(true);
  const text = readFileSync(path, "utf8");
  const doc = parseYaml(text);
  expect(doc && typeof doc === "object", `${path} must parse to an object`).toBe(true);
  return doc as Record<string, unknown>;
}

describe("docker-compose overlay (Phase 17 LOCAL-01)", () => {
  it("Test 1: overlay defines the 5 required new services; any extras must be profile-only base overrides", () => {
    const overlay = loadYaml(OVERLAY_PATH);
    const services = (overlay.services ?? {}) as Record<string, unknown>;
    // (a) All 5 required overlay-owned services must be present.
    for (const required of OVERLAY_SERVICES) {
      expect(services, `overlay must define '${required}'`).toHaveProperty(required);
    }
    // (b) Any extra key must be the name of a base service (D-02a evolution:
    // only profile-overrides of base services are allowed; net-new services
    // outside OVERLAY_SERVICES would silently expand the overlay surface).
    const extras = Object.keys(services).filter((k) => !OVERLAY_SERVICES.includes(k));
    for (const extra of extras) {
      expect(
        BASE_SERVICES,
        `extra service '${extra}' is neither in OVERLAY_SERVICES nor a base-service profile override`,
      ).toContain(extra);
    }
  });

  it("Test 2: any base-service override in the overlay has ONLY `profiles:` (no shadowing — D-02a relaxed)", () => {
    const overlay = loadYaml(OVERLAY_PATH);
    const services = (overlay.services ?? {}) as Record<string, unknown>;
    const overlapping = BASE_SERVICES.filter((name) => name in services);
    for (const name of overlapping) {
      const block = (services[name] ?? {}) as Record<string, unknown>;
      const keys = Object.keys(block).sort();
      // D-02a evolution: a base-service block in the overlay is permitted iff
      // it has exactly one key, `profiles:`. Anything else (image, command,
      // environment, ports, depends_on, etc.) is forbidden shadowing.
      expect(
        keys,
        `base-service '${name}' override in overlay must have ONLY 'profiles:' as sub-keys (got: ${keys.join(",")})`,
      ).toEqual(["profiles"]);
    }
  });

  it.skipIf(process.env.DOCKER_AVAILABLE !== "1")(
    "Test 3: docker compose -f base -f overlay config -q parses cleanly",
    () => {
      const cmd = `docker compose -f ${BASE_PATH} -f ${OVERLAY_PATH} config -q`;
      // execSync throws on non-zero exit; the assertion is that it does NOT throw.
      expect(() => execSync(cmd, { stdio: "pipe" })).not.toThrow();
    },
  );

  it("Test 4: overlay's citrineos-net matches base by explicit name and is NOT marked external (Pitfall 3 + single-invocation merge)", () => {
    // D-02a evolution (17-02 fix-forward, see SUMMARY.md deviation #5):
    // The single-invocation `compose up -f base -f overlay` pattern requires
    // both files' network definitions to merge into ONE created network.
    // `external: true` would force Compose to expect the network to pre-exist
    // and error out before any service starts. The match-by-explicit-`name:`
    // Pitfall 3 mitigation is still mandatory; the external flag is not.
    const base = loadYaml(BASE_PATH);
    const overlay = loadYaml(OVERLAY_PATH);
    const baseNet = (base.networks as Record<string, any>)?.["citrineos-net"];
    const overlayNet = (overlay.networks as Record<string, any>)?.["citrineos-net"];
    expect(baseNet, "base must define citrineos-net").toBeDefined();
    expect(overlayNet, "overlay must define citrineos-net").toBeDefined();
    expect(baseNet?.name, "base must set explicit network name").toBe(
      "vcn-bench-citrineos-net",
    );
    expect(overlayNet?.name, "overlay must reference the same explicit name").toBe(
      "vcn-bench-citrineos-net",
    );
    // Forbid `external: true` (or any truthy `external` value) — single-shot
    // `up` cannot resolve a not-yet-created external network.
    expect(
      overlayNet?.external,
      "overlay must NOT mark citrineos-net as external (single-invocation merge pattern)",
    ).toBeFalsy();
  });
});

describe("docker-compose ec2-hardening overlay (Phase 18 HARDEN-02)", () => {
  // Setup: assert that the ec2-rabbitmq.conf file exists (Task 1 prerequisite).
  beforeAll(() => {
    expect(existsSync(EC2_RABBITMQ_CONF_PATH), "tools/internal/ec2-rabbitmq.conf must exist (Task 1)").toBe(true);
  });

  it("Test 1: citrineos service has NODE_OPTIONS and memory limit", () => {
    const ec2 = loadYaml(EC2_HARDENING_PATH);
    const services = (ec2.services ?? {}) as Record<string, any>;
    const citrineosEnv = (services.citrineos?.environment ?? {}) as Record<string, unknown>;
    const nodeOptions = citrineosEnv["NODE_OPTIONS"];
    expect(typeof nodeOptions, "NODE_OPTIONS must be a string").toBe("string");
    expect(
      (nodeOptions as string),
      "NODE_OPTIONS must contain --max-old-space-size=8192",
    ).toMatch(/--max-old-space-size=8192/);
    const memoryLimit = services.citrineos?.deploy?.resources?.limits?.memory;
    expect(memoryLimit, "deploy.resources.limits.memory must equal '10g'").toBe("10g");
  });

  it("Test 2: rabbitmq service mounts ec2-rabbitmq.conf and sets ulimits", () => {
    const ec2 = loadYaml(EC2_HARDENING_PATH);
    const services = (ec2.services ?? {}) as Record<string, any>;
    const rabbitmqVolumes = services.rabbitmq?.volumes;
    expect(Array.isArray(rabbitmqVolumes), "rabbitmq.volumes must be an array").toBe(true);
    const hasConfMount = (rabbitmqVolumes as unknown[]).some(
      (v) => typeof v === "string" && v.includes("ec2-rabbitmq.conf:/etc/rabbitmq/conf.d/99-vcn-bench.conf:ro"),
    );
    expect(hasConfMount, "rabbitmq.volumes must include ec2-rabbitmq.conf:/etc/rabbitmq/conf.d/99-vcn-bench.conf:ro").toBe(true);
    const ulimitsSoft = services.rabbitmq?.ulimits?.nofile?.soft;
    const ulimitsHard = services.rabbitmq?.ulimits?.nofile?.hard;
    expect(
      typeof ulimitsSoft === "number" && ulimitsSoft >= 65536,
      "rabbitmq.ulimits.nofile.soft must be >= 65536",
    ).toBe(true);
    expect(
      typeof ulimitsHard === "number" && ulimitsHard >= 65536,
      "rabbitmq.ulimits.nofile.hard must be >= 65536",
    ).toBe(true);
    // Assert RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS is present and sets +P 2000000.
    // This raises the Erlang process table from 262,144 to 2,000,000 — critical
    // tuning for 1000-VCN AMQP load (HARDEN-02). A future edit removing or
    // misspelling this key would silently degrade scale-test capacity.
    const rabbitmqEnv = (services.rabbitmq?.environment ?? {}) as Record<string, unknown>;
    const erlArgs = rabbitmqEnv["RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS"];
    expect(typeof erlArgs, "RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS must be a string").toBe("string");
    expect(
      (erlArgs as string),
      "RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS must contain +P 2000000",
    ).toMatch(/\+P\s+2000000/);
  });

  it("Test 3: postgresql service command sets max_connections=200", () => {
    const ec2 = loadYaml(EC2_HARDENING_PATH);
    const services = (ec2.services ?? {}) as Record<string, any>;
    const cmd = services.postgresql?.command;
    expect(typeof cmd, "postgresql.command must be a string").toBe("string");
    expect(
      (cmd as string),
      "postgresql.command must contain max_connections=200",
    ).toContain("max_connections=200");
  });

  it.skipIf(process.env.DOCKER_AVAILABLE !== "1")(
    "Test 4: three-file merge parses with docker compose config -q",
    () => {
      const cmd = `docker compose -f ${BASE_PATH} -f ${OVERLAY_PATH} -f ${EC2_HARDENING_PATH} config -q`;
      // execSync throws on non-zero exit; the assertion is that it does NOT throw.
      expect(() => execSync(cmd, { stdio: "pipe" })).not.toThrow();
    },
  );

  it("Test 5: ec2-hardening overlay defines ONLY HARDEN-02 services and does NOT mark network external", () => {
    const ec2 = loadYaml(EC2_HARDENING_PATH);
    const services = (ec2.services ?? {}) as Record<string, any>;
    const allowedServices = ["citrineos", "rabbitmq", "postgresql"];
    const actualServices = Object.keys(services);
    for (const svc of actualServices) {
      expect(
        allowedServices,
        `ec2-hardening must not define service '${svc}' (only citrineos, rabbitmq, postgresql allowed)`,
      ).toContain(svc);
    }
    const ec2Net = (ec2.networks as Record<string, any>)?.["citrineos-net"];
    expect(ec2Net, "ec2-hardening must define citrineos-net network").toBeDefined();
    expect(
      ec2Net?.name,
      "ec2-hardening network citrineos-net must set name to vcn-bench-citrineos-net",
    ).toBe("vcn-bench-citrineos-net");
    expect(
      ec2Net?.external,
      "ec2-hardening must NOT mark citrineos-net as external (Pitfall 4)",
    ).toBeFalsy();
  });

  it("Test 6 (Phase 20 SCALE-FIX A2): ec2-rabbitmq.conf documents that consumer_prefetch is not a valid RabbitMQ 3.12 key", () => {
    // consumer_prefetch is NOT a valid RabbitMQ 3.12 rabbitmq.conf key — discovered during Phase 20
    // execution. The setting is intentionally commented out with an explanatory comment.
    // Flow control is applied at the AMQP channel level via stationChannel.prefetch(1) in
    // CitrineOS receiver.js (B1 patch), not via server-side config.
    expect(existsSync(EC2_RABBITMQ_CONF_PATH), "tools/internal/ec2-rabbitmq.conf must exist").toBe(true);

    const confText = readFileSync(EC2_RABBITMQ_CONF_PATH, "utf8");
    const lines = confText.split("\n");

    // Assert the key is commented out (not active — active entry would cause RabbitMQ boot failure).
    const commentedLine = lines.find((l) => /^#\s*consumer_prefetch\s*=/.test(l));
    expect(
      commentedLine,
      "ec2-rabbitmq.conf must have consumer_prefetch commented out (not a valid RabbitMQ 3.12 key; active entry causes boot failure)",
    ).toBeDefined();

    // Assert no active (uncommented) consumer_prefetch line exists.
    const activeLine = lines.find((l) => /^consumer_prefetch\s*=/.test(l));
    expect(
      activeLine,
      "ec2-rabbitmq.conf must NOT have an active consumer_prefetch line (not a valid RabbitMQ 3.12 key)",
    ).toBeUndefined();

    // Assert the explanation comment is present.
    expect(
      confText.includes("NOT a valid RabbitMQ"),
      "ec2-rabbitmq.conf must explain why consumer_prefetch is commented out",
    ).toBe(true);
  });
});
