// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Builds the six Audit Packs test files qa/qa-five-screens.md's Setup section
 * specifies, from one real run's own audit pack — generated into an OS tmpdir
 * at test time rather than committed to the repo (one of them is a 200+ MB
 * zip, and the other five are derived from a specific run's real archive, not
 * static fixtures).
 *
 * Shells out to python3's stdlib `zipfile` rather than adding a JS zip
 * dependency — python3 is already a first-class, CI-installed runtime for
 * this repo (tools/optivgi-sidecar, uv.lock), and `zipfile` can edit one
 * entry of an existing archive without re-reading every other one by hand.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { APIRequestContext } from "@playwright/test";

export interface AuditPackFixtures {
  good: string;
  tampered: string;
  legacy: string;
  notAPack: string;
  notesTxt: string;
  bigZip: string;
}

const BUILD_SCRIPT = `
import sys, zipfile

good, tampered, legacy, not_a_pack = sys.argv[1:5]

# tampered.zip: good.zip with one digit flipped inside run_manifest.json.
with zipfile.ZipFile(good) as zin:
    manifest = bytearray(zin.read("audit_pack/run_manifest.json"))
for i, b in enumerate(manifest):
    if 48 <= b <= 57:
        manifest[i] = 48 + ((b - 48 + 1) % 10)
        break
with zipfile.ZipFile(good) as zin, zipfile.ZipFile(tampered, "w", zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        data = bytes(manifest) if item.filename == "audit_pack/run_manifest.json" else zin.read(item.filename)
        zout.writestr(item, data)

# legacy.zip: good.zip with scenario.yaml dropped and checksums.txt updated to match.
with zipfile.ZipFile(good) as zin:
    checksums = zin.read("audit_pack/checksums.txt").decode()
new_checksums = "\\n".join(l for l in checksums.splitlines() if "scenario.yaml" not in l) + "\\n"
with zipfile.ZipFile(good) as zin, zipfile.ZipFile(legacy, "w", zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        if item.filename == "audit_pack/scenario.yaml":
            continue
        data = new_checksums.encode() if item.filename == "audit_pack/checksums.txt" else zin.read(item.filename)
        zout.writestr(item, data)

# not-a-pack.zip: a zip with no checksums.txt at all.
with zipfile.ZipFile(not_a_pack, "w", zipfile.ZIP_DEFLATED) as zout:
    zout.writestr("hello.txt", "just some random zip contents, not an audit pack\\n")
`;

export async function buildAuditPackFixtures(
  request: APIRequestContext,
  runId: string,
): Promise<AuditPackFixtures> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-audit-pack-"));

  await request.post(`/api/runs/${runId}/build-audit-pack`);
  const res = await request.get(`/api/runs/${runId}/audit-pack`);
  const goodPath = path.join(dir, "good.zip");
  fs.writeFileSync(goodPath, await res.body());

  const tamperedPath = path.join(dir, "tampered.zip");
  const legacyPath = path.join(dir, "legacy.zip");
  const notAPackPath = path.join(dir, "not-a-pack.zip");
  const scriptPath = path.join(dir, "build.py");
  fs.writeFileSync(scriptPath, BUILD_SCRIPT);
  execFileSync("python3", [scriptPath, goodPath, tamperedPath, legacyPath, notAPackPath]);

  const notesTxtPath = path.join(dir, "notes.txt");
  fs.writeFileSync(notesTxtPath, "hello\n");

  const bigZipPath = path.join(dir, "big.zip");
  const fd = fs.openSync(bigZipPath, "w");
  fs.ftruncateSync(fd, 246 * 1024 * 1024);
  fs.closeSync(fd);

  return {
    good: goodPath,
    tampered: tamperedPath,
    legacy: legacyPath,
    notAPack: notAPackPath,
    notesTxt: notesTxtPath,
    bigZip: bigZipPath,
  };
}
