#!/usr/bin/env node
/**
 * Add the Apache-2.0 license header to every source file this project owns.
 *
 * Idempotent: a file that already contains `SPDX-License-Identifier` is skipped,
 * so this can be re-run after adding files and will only touch the new ones.
 * Run with `--check` to report what WOULD change and exit 1 if anything is
 * missing — that is the mode a CI gate would use.
 *
 * Deliberate exclusions, each for a reason:
 *
 *   - JSON has no comment syntax. There is nothing legal to do to a .json file.
 *   - Markdown is covered by the LICENSE section in README.md.
 *   - vendor/ is upstream Opti-VGI at a pinned revision, Apache-2.0 already, and
 *     stamping our copyright on an unmodified third-party tree would be a false
 *     claim. Same for client/src/components/ui/ (vendored shadcn/ui).
 *   - tools/internal/citrineos-receiver-b1.js and tools/internal/optivgi_app_override.py carry
 *     someone else's copyright and their own SPDX line. Leave them alone.
 *   - migrations/*.sql is drizzle-generated.
 *   - .d.ts shims are hand-written but conventionally skipped.
 *
 * A shebang must stay on line 1 or the file stops being executable, so the
 * header is inserted AFTER it. Same for `<!DOCTYPE html>`.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const CHECK_ONLY = process.argv.includes("--check");

const COPYRIGHT = "Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.";
const SPDX = "SPDX-License-Identifier: Apache-2.0";
const POINTER = "See the LICENSE file in the repository root for the full license text.";

/** Comment style per extension. */
const STYLES = {
  ".ts": "line",
  ".tsx": "line",
  ".js": "line",
  ".mjs": "line",
  ".mts": "line",
  ".py": "hash",
  ".sh": "hash",
  ".yaml": "hash",
  ".yml": "hash",
  ".css": "block",
  ".html": "html",
};

const EXCLUDED_DIRS = [
  "vendor/",
  "client/src/components/ui/",
  "migrations/",
  "data/",
  "attached_assets/",
  "runs/",
  "dist/",
  "node_modules/",
];

/** Third-party copyright holders living outside vendor/. Never touch these. */
const EXCLUDED_FILES = new Set([
  "tools/internal/citrineos-receiver-b1.js",
  "tools/internal/optivgi_app_override.py",
]);

function renderHeader(style) {
  switch (style) {
    case "line":
      return `// ${COPYRIGHT}\n// ${SPDX}\n// ${POINTER}\n`;
    case "hash":
      return `# ${COPYRIGHT}\n# ${SPDX}\n# ${POINTER}\n`;
    case "block":
      return `/*\n * ${COPYRIGHT}\n * ${SPDX}\n * ${POINTER}\n */\n`;
    case "html":
      return `<!--\n  ${COPYRIGHT}\n  ${SPDX}\n  ${POINTER}\n-->\n`;
    default:
      throw new Error(`unknown comment style: ${style}`);
  }
}

function isExcluded(file) {
  if (EXCLUDED_FILES.has(file)) return true;
  if (file.endsWith(".d.ts")) return true;
  if (EXCLUDED_DIRS.some((d) => file.startsWith(d))) return true;
  return false;
}

/**
 * Where the header goes. Returns a character offset into the file.
 *
 * Line 1 is not always available: a shebang must stay first or the file stops
 * being executable, and an HTML comment before <!DOCTYPE html> is invalid.
 */
function insertionOffset(content, ext) {
  if (content.startsWith("#!")) {
    const nl = content.indexOf("\n");
    return nl === -1 ? content.length : nl + 1;
  }
  if (ext === ".html") {
    const m = /^<!DOCTYPE[^>]*>\s*\n?/i.exec(content);
    if (m) return m[0].length;
  }
  return 0;
}

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean);

const missing = [];
let changed = 0;
let skipped = 0;

for (const file of tracked) {
  const ext = path.extname(file);
  const style = STYLES[ext];
  if (!style) continue;
  if (isExcluded(file)) continue;

  let content;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    continue; // binary or unreadable
  }

  if (content.includes("SPDX-License-Identifier")) {
    skipped += 1;
    continue;
  }

  missing.push(file);
  if (CHECK_ONLY) continue;

  const at = insertionOffset(content, ext);
  const header = renderHeader(style);
  // A blank line after the header, unless the file already starts with one.
  const rest = content.slice(at);
  const sep = rest.startsWith("\n") ? "" : "\n";
  writeFileSync(file, content.slice(0, at) + header + sep + rest);
  changed += 1;
}

if (CHECK_ONLY) {
  if (missing.length === 0) {
    console.log(`OK — every in-scope file carries the license header (${skipped} checked).`);
    process.exit(0);
  }
  console.error(`Missing license header in ${missing.length} file(s):`);
  for (const f of missing.slice(0, 40)) console.error(`  ${f}`);
  if (missing.length > 40) console.error(`  … and ${missing.length - 40} more`);
  process.exit(1);
}

console.log(`Added header to ${changed} file(s). ${skipped} already had one.`);
