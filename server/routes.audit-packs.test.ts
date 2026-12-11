// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import { setupAuth } from "./auth.js";
import { registerRoutes } from "./routes.js";
import { MemStorage, storage } from "./storage.js";
import { tmpdir } from "os";
import { readdirSync, mkdirSync, writeFileSync, rmSync, existsSync } from "fs";
import { join, basename } from "path";
import { randomUUID } from "crypto";
import { sha256 } from "../core/utils/hash.js";

// ---- Test app setup (matches server/routes.test.ts pattern) ----

async function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  setupAuth(app);
  const httpServer = createServer(app);
  return { app, httpServer };
}

async function getAuthToken(baseUrl: string): Promise<string> {
  // Reset registerRateLimiter before each registration call to prevent 5/hour/IP
  // exhaustion when multiple test files share the 127.0.0.1 IP key (Rule 1 fix).
  try {
    const { registerRateLimiter } = await import("./auth.js") as any;
    registerRateLimiter?.resetKey("127.0.0.1");
  } catch { /* Plan 04 not yet landed — ignore */ }
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: `user_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      password: "testpass123",
    }),
  });
  const body = (await res.json()) as any;
  return body.token;
}

// ---- In-memory ZIP builder for test fixtures ----

/**
 * Build a test audit ZIP in memory.
 * - Files in `files` map are checksummed and added to checksums.txt (sorted by path).
 * - extraEntries bypass the checksum step (used for path-traversal injection).
 */
async function buildTestAuditZip(
  files: Record<string, string | Buffer>,
  opts?: { extraEntries?: Array<{ name: string; data: Buffer | string }> },
): Promise<Buffer> {
  // Dynamic import to avoid TS complaints about missing @types/archiver
   
  const archiver = ((await import("archiver")) as unknown as { default: any }).default;

  return new Promise((resolve, reject) => {
    const archive = archiver("zip", { zlib: { level: 1 } });
    const chunks: Buffer[] = [];
    archive.on("data", (chunk: Buffer) => chunks.push(chunk));
    archive.on("end", () => resolve(Buffer.concat(chunks)));
    archive.on("error", reject);

    // Compute checksums for each file entry
    const checksumLines: string[] = [];
    for (const [name, content] of Object.entries(files)) {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf-8");
      const hash = sha256(buf);
      checksumLines.push(`${hash}  ${name}`);
      archive.append(buf, { name });
    }

    // Sort alphabetically by path (matches AuditPackBuilder.generateChecksums)
    checksumLines.sort((a, b) => {
      const pathA = a.split("  ")[1] ?? "";
      const pathB = b.split("  ")[1] ?? "";
      return pathA.localeCompare(pathB);
    });

    const checksumContent = checksumLines.join("\n") + "\n";
    archive.append(Buffer.from(checksumContent, "utf-8"), { name: "checksums.txt" });

    // Extra entries bypass checksum (e.g., path traversal injection)
    if (opts?.extraEntries) {
      for (const entry of opts.extraEntries) {
        archive.append(
          Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf-8"),
          { name: entry.name },
        );
      }
    }

    archive.finalize();
  });
}

/**
 * Build a minimal raw ZIP buffer with a literal path traversal entry name.
 * Archiver normalizes "../" in entry names, so we write raw ZIP bytes to test
 * path traversal rejection at the yauzl extraction layer.
 *
 * ZIP local file header format (PKZIP spec):
 *   Signature: 0x04034b50
 *   Version needed, general purpose bits, compression (stored=0)
 *   Last mod time/date, CRC-32, compressed/uncompressed size
 *   Filename length, extra field length
 *   Filename, extra field, file data
 *
 * Central directory + end of central directory follow.
 */
function buildTraversalZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localHeaders: Buffer[] = [];
  const centralDirs: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf-8");
    const data = entry.data;
    const crc32 = computeCrc32(data);

    // Local file header
    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0); // signature
    localHeader.writeUInt16LE(20, 4);          // version needed
    localHeader.writeUInt16LE(0, 6);           // general purpose bits
    localHeader.writeUInt16LE(0, 8);           // compression: stored
    localHeader.writeUInt16LE(0, 10);          // last mod time
    localHeader.writeUInt16LE(0, 12);          // last mod date
    localHeader.writeUInt32LE(crc32, 14);      // crc32
    localHeader.writeUInt32LE(data.length, 18); // compressed size
    localHeader.writeUInt32LE(data.length, 22); // uncompressed size
    localHeader.writeUInt16LE(nameBytes.length, 26); // filename length
    localHeader.writeUInt16LE(0, 28);          // extra field length
    nameBytes.copy(localHeader, 30);

    // Central directory header
    const centralDir = Buffer.alloc(46 + nameBytes.length);
    centralDir.writeUInt32LE(0x02014b50, 0);   // central dir signature
    centralDir.writeUInt16LE(20, 4);           // version made by
    centralDir.writeUInt16LE(20, 6);           // version needed
    centralDir.writeUInt16LE(0, 8);            // general purpose bits
    centralDir.writeUInt16LE(0, 10);           // compression
    centralDir.writeUInt16LE(0, 12);           // last mod time
    centralDir.writeUInt16LE(0, 14);           // last mod date
    centralDir.writeUInt32LE(crc32, 16);       // crc32
    centralDir.writeUInt32LE(data.length, 20); // compressed size
    centralDir.writeUInt32LE(data.length, 24); // uncompressed size
    centralDir.writeUInt16LE(nameBytes.length, 28); // filename length
    centralDir.writeUInt16LE(0, 30);           // extra field length
    centralDir.writeUInt16LE(0, 32);           // comment length
    centralDir.writeUInt16LE(0, 34);           // disk start
    centralDir.writeUInt16LE(0, 36);           // internal attr
    centralDir.writeUInt32LE(0, 38);           // external attr
    centralDir.writeUInt32LE(offset, 42);      // local header offset
    nameBytes.copy(centralDir, 46);

    localHeaders.push(localHeader, data);
    centralDirs.push(centralDir);
    offset += localHeader.length + data.length;
  }

  const centralDirStart = offset;
  const centralDirBuf = Buffer.concat(centralDirs);

  // End of central directory record
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);             // signature
  eocd.writeUInt16LE(0, 4);                       // disk number
  eocd.writeUInt16LE(0, 6);                       // disk with central dir
  eocd.writeUInt16LE(entries.length, 8);          // entries on disk
  eocd.writeUInt16LE(entries.length, 10);         // total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12);  // central dir size
  eocd.writeUInt32LE(centralDirStart, 16);        // central dir offset
  eocd.writeUInt16LE(0, 20);                      // comment length

  return Buffer.concat([...localHeaders, centralDirBuf, eocd]);
}

/** CRC-32 computation per PKZIP spec (polynomial 0xEDB88320) */
function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let j = 0; j < 8; j++) {
      if (crc & 1) crc = (crc >>> 1) ^ 0xedb88320;
      else crc = crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---- Test fixtures ----

const SCENARIO_YAML = "name: test\nvcn_count: 6\n";
const RUN_MANIFEST = '{"run_id":"test","scenario":{"name":"test"}}';
const SCORECARD = '{"overall_status":"pass"}';
const TELEMETRY = '{"event":"test"}\n';

// ---- Integration tests ----

describe("POST /api/audit-packs/verify + GET /api/scenarios/db/find-by-hash", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let orgId: string;
  let userId: string;

  beforeAll(async () => {
    const { app, httpServer } = await createTestApp();
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;
    token = await getAuthToken(baseUrl);

    // Fetch orgId and userId from /api/auth/me
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const me = (await meRes.json()) as any;
    orgId = me.user.orgId;
    userId = me.user.id;
  });

  afterAll(() => {
    server?.close();
  });

  it("POST /api/audit-packs/verify with valid ZIP returns all-match report", async () => {
    const zipBuffer = await buildTestAuditZip({
      "scenario.yaml": SCENARIO_YAML,
      "run_manifest.json": RUN_MANIFEST,
      "metrics/scorecard.json": SCORECARD,
      "telemetry/events.jsonl": TELEMETRY,
    });

    const formData = new FormData();
    formData.append(
      "auditPack",
      new Blob([zipBuffer], { type: "application/zip" }),
      "test.zip",
    );

    const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(Array.isArray(body.files)).toBe(true);
    expect(body.files.length).toBeGreaterThan(0);
    for (const f of body.files) {
      expect(f.match).toBe(true);
      // PD-50-14: every file entry now carries its size in bytes.
      expect(typeof f.size).toBe("number");
      expect(f.size).toBeGreaterThan(0);
    }
    expect(typeof body.yamlContent).toBe("string");
    expect(body.yamlContent.length).toBeGreaterThan(0);
    // yamlHash should equal sha256(yamlContent)
    expect(body.yamlHash).toBe(sha256(body.yamlContent));
    // PD-50-14: no uncovered files in a pack where every file is checksummed.
    expect(body.uncovered).toEqual([]);
  });

  // --- PD-50-14: pack facts, uncovered files, NOT_AUDIT_PACK ---------------

  it("POST /api/audit-packs/verify returns pack facts from run_manifest.json with manifestMatch true", async () => {
    const manifest = JSON.stringify({
      run_id: "11111111-2222-3333-4444-555555555555",
      scenario: { name: "pack-facts-scenario" },
      execution: { status: "completed", end_time: "2026-11-01T12:00:00.000Z" },
      measured: { app_version: "1.8.0+abcdef" },
      operator_declared: { label: "Pack facts smoke" },
    });

    const zipBuffer = await buildTestAuditZip({
      "scenario.yaml": SCENARIO_YAML,
      "run_manifest.json": manifest,
      "metrics/scorecard.json": SCORECARD,
    });

    const formData = new FormData();
    formData.append(
      "auditPack",
      new Blob([zipBuffer], { type: "application/zip" }),
      "test.zip",
    );

    const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.pack).toBeTruthy();
    expect(body.pack.runId).toBe("11111111-2222-3333-4444-555555555555");
    expect(body.pack.scenarioName).toBe("pack-facts-scenario");
    expect(body.pack.appVersion).toBe("1.8.0+abcdef");
    expect(body.pack.runStatus).toBe("completed");
    expect(body.pack.endedAt).toBe("2026-11-01T12:00:00.000Z");
    expect(body.pack.runLabel).toBe("Pack facts smoke");
    expect(body.pack.manifestMatch).toBe(true);
  });

  it("POST /api/audit-packs/verify lists an extra unlisted file in uncovered, excluding checksums.txt", async () => {
    const zipBuffer = await buildTestAuditZip(
      {
        "scenario.yaml": SCENARIO_YAML,
        "run_manifest.json": RUN_MANIFEST,
      },
      { extraEntries: [{ name: "index.md", data: "not tracked" }] },
    );

    const formData = new FormData();
    formData.append(
      "auditPack",
      new Blob([zipBuffer], { type: "application/zip" }),
      "test.zip",
    );

    const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(Array.isArray(body.uncovered)).toBe(true);
    expect(body.uncovered).toContain("index.md");
    expect(body.uncovered).not.toContain("checksums.txt");
  });

  it("POST /api/audit-packs/verify with no checksums.txt returns 400 NOT_AUDIT_PACK", async () => {

    const archiver = ((await import("archiver")) as unknown as { default: any }).default;
    const zipBuffer = await new Promise<Buffer>((resolve, reject) => {
      const archive = archiver("zip", { zlib: { level: 1 } });
      const chunks: Buffer[] = [];
      archive.on("data", (chunk: Buffer) => chunks.push(chunk));
      archive.on("end", () => resolve(Buffer.concat(chunks)));
      archive.on("error", reject);
      archive.append(Buffer.from(SCENARIO_YAML, "utf-8"), { name: "scenario.yaml" });
      archive.finalize();
    });

    const formData = new FormData();
    formData.append(
      "auditPack",
      new Blob([zipBuffer], { type: "application/zip" }),
      "test.zip",
    );

    const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("NOT_AUDIT_PACK");
  });

  it("POST /api/audit-packs/verify with tampered scenario.yaml returns match:false for that file only", async () => {
    // Build a valid ZIP first, then tamper: use the CORRECT hash in checksums.txt
    // but put different content in the ZIP entry.
    const correctContent = SCENARIO_YAML;
    const tamperedContent = SCENARIO_YAML + "# tampered\n";

    // Build manually so checksums.txt has the hash of correctContent, but entry has tamperedContent
     
    const archiver = ((await import("archiver")) as unknown as { default: any }).default;
    const zipBuffer = await new Promise<Buffer>((resolve, reject) => {
      const archive = archiver("zip", { zlib: { level: 1 } });
      const chunks: Buffer[] = [];
      archive.on("data", (chunk: Buffer) => chunks.push(chunk));
      archive.on("end", () => resolve(Buffer.concat(chunks)));
      archive.on("error", reject);

      const otherFiles: Record<string, string> = {
        "run_manifest.json": RUN_MANIFEST,
        "metrics/scorecard.json": SCORECARD,
        "telemetry/events.jsonl": TELEMETRY,
      };

      // Checksums use the CORRECT hash for scenario.yaml
      const correctHash = sha256(Buffer.from(correctContent, "utf-8"));
      const checksumLines: string[] = [`${correctHash}  scenario.yaml`];

      for (const [name, content] of Object.entries(otherFiles)) {
        const buf = Buffer.from(content, "utf-8");
        const hash = sha256(buf);
        checksumLines.push(`${hash}  ${name}`);
        archive.append(buf, { name });
      }

      checksumLines.sort((a, b) => {
        const pathA = a.split("  ")[1] ?? "";
        const pathB = b.split("  ")[1] ?? "";
        return pathA.localeCompare(pathB);
      });

      archive.append(Buffer.from(checksumLines.join("\n") + "\n", "utf-8"), {
        name: "checksums.txt",
      });
      // Use tampered content in the actual entry
      archive.append(Buffer.from(tamperedContent, "utf-8"), { name: "scenario.yaml" });

      archive.finalize();
    });

    const formData = new FormData();
    formData.append(
      "auditPack",
      new Blob([zipBuffer], { type: "application/zip" }),
      "test.zip",
    );

    const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const scenarioRow = body.files.find((f: any) => f.path === "scenario.yaml");
    expect(scenarioRow).toBeDefined();
    expect(scenarioRow.match).toBe(false);
    // All other rows should match
    const otherRows = body.files.filter((f: any) => f.path !== "scenario.yaml");
    for (const f of otherRows) {
      expect(f.match).toBe(true);
    }
    // CR-02: yamlContent must be null when scenario.yaml integrity fails
    expect(body.yamlContent).toBeNull();
    expect(body.yamlHash).toBeNull();
  });

  it("POST /api/audit-packs/verify with ../evil.txt entry returns 400 INVALID_ARCHIVE and no temp dir written", async () => {
    // Use raw ZIP builder to preserve literal "../evil.txt" entry name.
    // Archiver normalizes "../" in entry names to "evil.txt", so we must bypass it
    // and write raw ZIP bytes to test path traversal rejection at the yauzl layer.
    const scenarioBytes = Buffer.from(SCENARIO_YAML, "utf-8");
    const manifestBytes = Buffer.from(RUN_MANIFEST, "utf-8");
    const checksumContent = [
      `${sha256(scenarioBytes)}  scenario.yaml`,
      `${sha256(manifestBytes)}  run_manifest.json`,
    ].join("\n") + "\n";
    const zipBuffer = buildTraversalZipBuffer([
      { name: "scenario.yaml", data: scenarioBytes },
      { name: "run_manifest.json", data: manifestBytes },
      { name: "checksums.txt", data: Buffer.from(checksumContent, "utf-8") },
      { name: "../evil.txt", data: Buffer.from("evil", "utf-8") },
    ]);

    // Count vcn-bench-audit-* dirs before request
    const before = readdirSync(tmpdir()).filter((d) => d.startsWith("vcn-bench-audit-"));

    const formData = new FormData();
    formData.append(
      "auditPack",
      new Blob([zipBuffer], { type: "application/zip" }),
      "test.zip",
    );

    const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    // Count vcn-bench-audit-* dirs after request — must be same set (cleanup ran on error path)
    const after = readdirSync(tmpdir()).filter((d) => d.startsWith("vcn-bench-audit-"));

    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("INVALID_ARCHIVE");
    // Cleanup verification: same count of audit dirs before and after
    expect(after.length).toBe(before.length);
  });

  it("POST /api/audit-packs/verify result never contains a row with path === 'checksums.txt' (Pitfall 3)", async () => {
    const zipBuffer = await buildTestAuditZip({
      "scenario.yaml": SCENARIO_YAML,
      "run_manifest.json": RUN_MANIFEST,
      "metrics/scorecard.json": SCORECARD,
    });

    const formData = new FormData();
    formData.append(
      "auditPack",
      new Blob([zipBuffer], { type: "application/zip" }),
      "test.zip",
    );

    const res = await fetch(`${baseUrl}/api/audit-packs/verify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const checksumRow = body.files.find((f: any) => f.path === "checksums.txt");
    expect(checksumRow).toBeUndefined();
  });

  it("GET /api/scenarios/db/find-by-hash returns { scenarioId, name } on match", async () => {
    const yamlContent = "name: unique-scenario\nvcn_count: 10\n";
    const scenarioName = `recovery-test-${Date.now()}`;

    // Seed a scenario
    const scenario = await (storage as MemStorage).createScenario({
      orgId,
      userId,
      name: scenarioName,
      yamlContent,
      isTemplate: false,
    });

    const hash = sha256(yamlContent);

    const res = await fetch(
      `${baseUrl}/api/scenarios/db/find-by-hash?hash=${encodeURIComponent(hash)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.scenarioId).toBe(scenario.id);
    expect(body.name).toBe(scenarioName);
  });

  // --- F102: stored yaml_hash + fallback scan -------------------------------

  it("F102: createScenario stores the same hash the lookup sends", async () => {
    const yamlContent = `name: f102-stored-hash\nvcn_count: 3\n# ${Date.now()}\n`;
    const scenario = await (storage as MemStorage).createScenario({
      orgId, userId, name: "f102-stored-hash", yamlContent, isTemplate: false,
    });
    expect(scenario.yamlHash).toBe(sha256(yamlContent));
  });

  it("F102: a stored hash is found without paging through scenarios at all", async () => {
    const yamlContent = `name: f102-no-scan\nvcn_count: 4\n# ${Date.now()}\n`;
    const scenario = await (storage as MemStorage).createScenario({
      orgId, userId, name: "f102-no-scan", yamlContent, isTemplate: false,
    });

    // This is the whole point of the row: the scan must not run. Without the
    // stored hash the handler pages+hashes up to 1,000 documents per request.
    const realList = storage.listScenarios.bind(storage);
    let listCalls = 0;
    storage.listScenarios = ((p: Parameters<typeof realList>[0]) => {
      listCalls++;
      return realList(p);
    }) as typeof storage.listScenarios;
    try {
      const res = await fetch(
        `${baseUrl}/api/scenarios/db/find-by-hash?hash=${sha256(yamlContent)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).scenarioId).toBe(scenario.id);
    } finally {
      storage.listScenarios = realList;
    }
    expect(listCalls).toBe(0);
  });

  it("F102: a legacy row with no stored hash is still found, and gets back-filled", async () => {
    const yamlContent = `name: f102-legacy\nvcn_count: 7\n# ${Date.now()}\n`;
    const scenario = await (storage as MemStorage).createScenario({
      orgId, userId, name: "f102-legacy", yamlContent, isTemplate: false,
    });
    // Simulate a row written before the column existed.
    await (storage as MemStorage).setScenarioYamlHash(scenario.id, null as unknown as string);
    const before = await storage.getScenario(scenario.id);
    expect(before!.yamlHash).toBeNull();

    const res = await fetch(
      `${baseUrl}/api/scenarios/db/find-by-hash?hash=${sha256(yamlContent)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).scenarioId).toBe(scenario.id);

    // The scan must have persisted the hash, and must NOT have touched
    // updatedAt — the scenario list sorts on it.
    const after = await storage.getScenario(scenario.id);
    expect(after!.yamlHash).toBe(sha256(yamlContent));
    expect(after!.updatedAt).toEqual(before!.updatedAt);
  });

  it("F102: an upper-case hash matches (it never did before)", async () => {
    const yamlContent = `name: f102-uppercase\nvcn_count: 2\n# ${Date.now()}\n`;
    const scenario = await (storage as MemStorage).createScenario({
      orgId, userId, name: "f102-uppercase", yamlContent, isTemplate: false,
    });
    const res = await fetch(
      `${baseUrl}/api/scenarios/db/find-by-hash?hash=${sha256(yamlContent).toUpperCase()}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).scenarioId).toBe(scenario.id);
  });

  it("F102: the fast path stays scoped to the caller's org", async () => {
    const yamlContent = `name: f102-other-org\nvcn_count: 5\n# ${Date.now()}\n`;
    const otherOrg = await storage.createOrganization({ name: `other-${Date.now()}` });
    await (storage as MemStorage).createScenario({
      orgId: otherOrg.id, userId, name: "f102-other-org", yamlContent, isTemplate: false,
    });

    const res = await fetch(
      `${baseUrl}/api/scenarios/db/find-by-hash?hash=${sha256(yamlContent)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(res.status).toBe(404);
  });

  it("GET /api/scenarios/db/find-by-hash returns 404 NOT_FOUND (not captured by :id route)", async () => {
    const res = await fetch(
      `${baseUrl}/api/scenarios/db/find-by-hash?hash=deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    );

    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    // Must have error.code === NOT_FOUND (not a Scenario shape — proves route ordering)
    expect(body.error?.code).toBe("NOT_FOUND");
    // Must NOT be a Scenario object shape (regression guard: db/:id would return { error: { code: "NOT_FOUND" } } from storage.getScenario)
    expect(body.id).toBeUndefined();
    expect(body.yamlContent).toBeUndefined();
  });
});

// ---- Build-audit-pack integration tests ----

describe("POST /api/runs/:id/build-audit-pack", () => {
  let server: Server;
  let baseUrl: string;
  let token: string;
  let orgId: string;
  let userId: string;

  // Collect every run dir created by this describe block for safe cleanup.
  const createdRunDirs: string[] = [];

  // Helper: safe rmSync — only deletes paths that are inside runs/ and have a non-empty run-id segment
  function safeRmRunDir(dirPath: string): void {
    const runsRoot = join(process.cwd(), "runs");
    // Verify path is inside runs/ and has a non-empty final segment (the run id)
    if (
      dirPath.startsWith(runsRoot + "/") &&
      basename(dirPath).length > 0 &&
      dirPath !== runsRoot
    ) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  }

  beforeAll(async () => {
    const { app, httpServer } = await createTestApp();
    await registerRoutes(httpServer, app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    server = httpServer;
    token = await getAuthToken(baseUrl);

    // Fetch orgId and userId from /api/auth/me
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const me = (await meRes.json()) as any;
    orgId = me.user.orgId;
    userId = me.user.id;
  });

  afterAll(() => {
    server?.close();
    for (const dir of createdRunDirs) {
      safeRmRunDir(dir);
    }
  });

  /**
   * Helper: create a MemStorage run record + real run directory with a full-shape
   * manifest and supporting artifact files. Returns the run record and run dir path.
   *
   * T-37-01 compliance: every run dir created is pushed onto createdRunDirs so
   * afterAll can remove it. The cleanup only operates on paths inside runs/.
   */
  async function createCompletedRunWithArtifacts(opts: {
    scenarioName?: string;
    vcnCount?: number;
    status?: "completed" | "failed";
  } = {}): Promise<{ run: any; runDir: string }> {
    const scenarioName = opts.scenarioName ?? `test-scenario-${Date.now()}`;
    const vcnCount = opts.vcnCount ?? 3;
    const finalStatus = opts.status ?? "completed";

    const run = await (storage as MemStorage).createRun({
      scenarioName,
      vcnCount,
      userId,
      orgId,
    });

    await (storage as MemStorage).updateRun(run.id, { status: finalStatus });

    const runDir = join(process.cwd(), "runs", run.id);

    // Create directory tree
    mkdirSync(join(runDir, "telemetry"), { recursive: true });
    mkdirSync(join(runDir, "metrics"), { recursive: true });

    // Track this directory for safe cleanup
    createdRunDirs.push(runDir);

    // Write full-shape run_manifest.json — all fields dereferenced by generateIndex()
    const manifest = {
      run_id: run.id,
      scenario: { name: scenarioName },
      execution: {
        seed: 42,
        start_time: new Date().toISOString(),
        end_time: new Date().toISOString(),
        duration_ms: 60000,
      },
      cohort: { vcn_count: vcnCount },
      telemetry: { event_count: 100 },
    };
    writeFileSync(join(runDir, "run_manifest.json"), JSON.stringify(manifest, null, 2));

    // Write supporting artifacts (missing artifacts only produce console.warn, not errors)
    writeFileSync(join(runDir, "scenario.yaml"), `name: ${scenarioName}\nvcn_count: ${vcnCount}\n`);
    writeFileSync(join(runDir, "resolved_scenario.json"), JSON.stringify({ name: scenarioName, vcn_count: vcnCount }));
    writeFileSync(join(runDir, "telemetry", "events.jsonl"), '{"event":"test"}\n');

    // Write a full scorecard so generateIndex's scorecard branch is exercised without throwing
    const scorecard = {
      overall_status: "pass",
      metrics: [],
    };
    writeFileSync(join(runDir, "metrics", "scorecard.json"), JSON.stringify(scorecard));

    return { run, runDir };
  }

  // ---- Task 1: Happy-path test (D-03) ----

  it("returns 200 with ok:true and writes audit_pack.zip to disk (completed run)", async () => {
    const { run, runDir } = await createCompletedRunWithArtifacts();

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/build-audit-pack`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;

    // Response shape assertions
    expect(body.ok).toBe(true);
    expect(typeof body.zipPath).toBe("string");

    // The ZIP must actually exist on disk — proves createZip() ran successfully (D-03)
    expect(existsSync(body.zipPath)).toBe(true);

    // Pin the on-disk location — must match what the download route reads from
    expect(body.zipPath).toBe(join(runDir, "audit_pack.zip"));
  });

  // ---- Task 2: Error-branch tests (D-04) ----

  it("returns 404 NOT_FOUND when run does not exist", async () => {
    const missingId = randomUUID();
    const res = await fetch(`${baseUrl}/api/runs/${missingId}/build-audit-pack`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("returns 409 RUN_IN_PROGRESS when run status is 'running'", async () => {
    // Create a run and set it to "running" (non-terminal status) — no run dir created
    const run = await (storage as MemStorage).createRun({
      scenarioName: `in-progress-scenario-${Date.now()}`,
      vcnCount: 1,
      userId,
      orgId,
    });
    await (storage as MemStorage).updateRun(run.id, { status: "running" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/build-audit-pack`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    // The status guard fires BEFORE the run-dir check
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("RUN_IN_PROGRESS");
  });

  it("returns 404 NO_RUN_DIR when completed run has no directory on disk", async () => {
    const run = await (storage as MemStorage).createRun({
      scenarioName: `no-dir-scenario-${Date.now()}`,
      vcnCount: 1,
      userId,
      orgId,
    });
    await (storage as MemStorage).updateRun(run.id, { status: "completed" });
    // Deliberately do NOT create runs/<id>/ on disk

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/build-audit-pack`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("NO_RUN_DIR");
  });

  it("returns 404 NO_MANIFEST when run dir exists but run_manifest.json is absent", async () => {
    const run = await (storage as MemStorage).createRun({
      scenarioName: `no-manifest-scenario-${Date.now()}`,
      vcnCount: 1,
      userId,
      orgId,
    });
    await (storage as MemStorage).updateRun(run.id, { status: "completed" });

    const runDir = join(process.cwd(), "runs", run.id);
    mkdirSync(runDir, { recursive: true });
    // Track for cleanup — no manifest written
    createdRunDirs.push(runDir);

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/build-audit-pack`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("NO_MANIFEST");
  });

  it("returns 200 for a 'failed' run with a valid manifest (failed runs must be exportable)", async () => {
    // The route allows status === "failed" as well as "completed"
    // This guards against tightening the condition to completed-only
    const { run } = await createCompletedRunWithArtifacts({ status: "failed" });

    const res = await fetch(`${baseUrl}/api/runs/${run.id}/build-audit-pack`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(typeof body.zipPath).toBe("string");
    expect(existsSync(body.zipPath)).toBe(true);
  });

  // ---- Phase 49-01: GET /api/runs/:id/audit-pack filename contract ----

  it("GET /api/runs/:id/audit-pack answers 200 with Content-Disposition audit_<id8>.zip after a build", async () => {
    const { run } = await createCompletedRunWithArtifacts();

    const buildRes = await fetch(`${baseUrl}/api/runs/${run.id}/build-audit-pack`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(buildRes.status).toBe(200);

    const downloadRes = await fetch(`${baseUrl}/api/runs/${run.id}/audit-pack`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("content-disposition")).toBe(
      `attachment; filename="audit_${run.id.slice(0, 8)}.zip"`,
    );
    // Drain the body so the connection can close cleanly.
    await downloadRes.arrayBuffer();
  });

  it("GET /api/runs/:id/audit-pack answers 404 NOT_FOUND with no content-disposition header for an unknown id", async () => {
    const missingId = randomUUID();
    const res = await fetch(`${baseUrl}/api/runs/${missingId}/audit-pack`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(404);
    expect(res.headers.get("content-disposition")).toBeNull();
    const body = (await res.json()) as any;
    expect(body.error?.code).toBe("NOT_FOUND");
  });
});
