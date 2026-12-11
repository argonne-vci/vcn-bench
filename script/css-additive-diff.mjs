#!/usr/bin/env node
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Order-insensitive proof that a CSS build only ADDED rules/declarations.
 *
 * Used by Phase 47 (Design System Foundation) to prove the v3 token-wiring
 * work is additive: every rule and declaration present in the pre-change
 * build must still be present, unchanged, in the post-change build, with
 * the sole deliberate exception of `--font-sans`/`--font-mono` (DSYS-02's
 * font swap). A straight text diff on minified CSS is useless here because
 * Tailwind/esbuild do not guarantee stable output ordering between builds —
 * this tool parses both files with postcss and compares *sets* of entries,
 * not line order.
 *
 * Each entry is keyed by (enclosing at-rule chain, rule selector, one
 * `prop:value` declaration) so a declaration that moved to a different rule,
 * or a rule that moved to a different `@media` block, is still correctly
 * matched as "unchanged" as long as the same selector/at-rule/declaration
 * triple exists somewhere in the new build.
 *
 * Usage: node script/css-additive-diff.mjs <before.css> <after.css>
 *   exit 0  — after is additive (optionally lists font-sans/font-mono as
 *             "allowed change"), prints `additive: <N> new entries`
 *   exit 1  — after is missing a before-entry that is not an allowed change
 *   exit 2  — wrong argument count
 */

import fs from "node:fs";
import postcss from "postcss";

const ALLOWED_CHANGED_PROPS = new Set(["--font-sans", "--font-mono"]);

function normalizeSelector(selector) {
  return selector.replace(/\s+/g, " ").trim();
}

/** Builds the dot-joined chain of enclosing @-rules (name + params) for a node. */
function atRuleChain(node) {
  const chain = [];
  let parent = node.parent;
  while (parent && parent.type !== "root") {
    if (parent.type === "atrule") {
      chain.unshift(`@${parent.name} ${(parent.params || "").trim()}`.trim());
    }
    parent = parent.parent;
  }
  return chain.join(" > ");
}

/** Parses a CSS file into an order-insensitive Set of (chain, selector, decl) entries. */
function buildEntrySet(cssPath) {
  const css = fs.readFileSync(cssPath, "utf-8");
  const root = postcss.parse(css, { from: cssPath });
  const entries = new Set();

  root.walkDecls((decl) => {
    const rule = decl.parent;
    const selector = rule && rule.type === "rule" ? normalizeSelector(rule.selector) : "";
    const chain = atRuleChain(decl);
    const prop = decl.prop.trim();
    const value = decl.value.trim();
    entries.add(`${chain}||${selector}||${prop}:${value}`);
  });

  return entries;
}

function propOfEntry(entry) {
  const declPart = entry.slice(entry.lastIndexOf("||") + 2);
  return declPart.slice(0, declPart.indexOf(":"));
}

function main() {
  const [, , beforePath, afterPath] = process.argv;

  if (!beforePath || !afterPath || process.argv.length > 4) {
    console.error("Usage: node script/css-additive-diff.mjs <before.css> <after.css>");
    process.exit(2);
    return;
  }

  const beforeEntries = buildEntrySet(beforePath);
  const afterEntries = buildEntrySet(afterPath);

  const missing = [];
  const allowedChanges = [];

  for (const entry of beforeEntries) {
    if (afterEntries.has(entry)) continue;
    if (ALLOWED_CHANGED_PROPS.has(propOfEntry(entry))) {
      allowedChanges.push(entry);
    } else {
      missing.push(entry);
    }
  }

  if (allowedChanges.length > 0) {
    console.log(`allowed change (${allowedChanges.length}):`);
    for (const entry of allowedChanges) {
      console.log(`  ${entry}`);
    }
  }

  if (missing.length > 0) {
    console.error(`MISSING (${missing.length} before-entries absent from after):`);
    for (const entry of missing) {
      console.error(`  ${entry}`);
    }
    process.exit(1);
    return;
  }

  const newEntries = [...afterEntries].filter((entry) => !beforeEntries.has(entry));
  console.log(`additive: ${newEntries.length} new entries`);
  process.exit(0);
}

main();
