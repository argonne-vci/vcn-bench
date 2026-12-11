// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-lint.ts — Phase 47 Plan 02 Task 2 (COPY-01 / A11Y-01).
 *
 * A TypeScript-AST-based linter for the display-copy and clickable-markup
 * rules this milestone's design (DESIGN.md) requires everywhere:
 *   - banned-word: "cap"/"setpoint" family wording that should read "limit"
 *   - dot-separator: middle-dot (·) strings used as a visual separator
 *   - glyph-icon: Unicode icon glyphs standing in for a real SVG icon
 *   - missing-hyphen: a bare "-"/"N/A"-style fallback instead of the shared
 *     MissingValue/MISSING_DASH primitive
 *   - clickable-non-button: a non-interactive element wired with onClick/
 *     onDoubleClick instead of a real <button>
 *
 * This module is test-support only — it is never imported by application
 * code (it reads arbitrary repo files from disk via `lintFiles`, which would
 * be a bundling liability in client code), only by `*.test.ts(x)` files that
 * want to assert "this file has zero display-copy/markup violations."
 *
 * `tr`/`TableRow` are deliberately exempt from clickable-non-button: a table
 * row used as a pointer hit-area is a common, accepted pattern in this
 * codebase, and every plan that keeps a row onClick also puts a real
 * `<button>` inside the row for keyboard/screen-reader users — the row click
 * is a convenience, not the only way to activate the action.
 */
import * as ts from "typescript";
import * as fs from "fs";
import * as path from "path";

export type CopyRule =
  | "banned-word"
  | "dot-separator"
  | "glyph-icon"
  | "missing-hyphen"
  | "clickable-non-button";

export interface CopyFinding {
  rule: CopyRule;
  line: number;
  text: string;
}

export interface CopyLintOptions {
  bannedWords?: RegExp;
  rules?: CopyRule[];
}

/** "limit", never "cap"/"setpoint" (see RESEARCH.md open question #1). */
export const DEFAULT_BANNED_WORDS = /\b(caps?|capped|setpoints?)\b/i;

/**
 * For files whose "Setpoint" labels name the Scenario Builder's distinct
 * `control.setpoint` timeline-block type (STATE.md 2026-11-02 resolution #1)
 * — only "cap"/"capped" is still banned there, "setpoint" is a legitimate
 * feature name in that context.
 */
export const CAP_ONLY_BANNED_WORDS = /\b(caps?|capped)\b/i;

const ALL_RULES: CopyRule[] = [
  "banned-word",
  "dot-separator",
  "glyph-icon",
  "missing-hyphen",
  "clickable-non-button",
];

/** JSX attribute names whose string value is never display copy. */
const EXCLUDED_ATTR_NAMES = new Set([
  "className", "class", "key", "id", "dataKey", "type", "name", "htmlFor",
  "href", "src", "role", "variant", "size", "side", "align", "orientation",
  "autoComplete", "stroke", "fill", "strokeDasharray",
]);

/** cn/clsx/cva arguments are class-name composition, never display copy. */
const CLASS_HELPER_NAMES = new Set(["cn", "clsx", "cva"]);

/** identifier/key-like strings (e.g. "control.setpoint") are never prose. */
const IDENTIFIER_LIKE = /^[a-z0-9_.:/-]*$/;

/**
 * Icon glyphs DESIGN.md forbids as display text — real icons must be drawn
 * SVG strokes (lucide-react). Deliberately excludes → ↔ … × — those are
 * typography (prose arrows, ellipsis, multipliers), not icon stand-ins; the
 * Login reference itself uses "→" and "×240".
 */
const GLYPH_ICON_REGEX = /[✓✔✗✘✕✖☰▾▸▴▲▼►◀◄⚠★☆↑↓↕]/;

/** U+00B7 (middle dot) or the literal HTML entity text "&middot;". */
const DOT_SEPARATOR_REGEX = /·|&middot;/;

/** The literal fallback strings a missing-value callsite might reach for. */
const MISSING_HYPHEN_VALUES = new Set(["-", "--", "–", "N/A", "n/a"]);

/** Elements a clickable-non-button finding can fire on. `tr`/`TableRow` excluded by design. */
const CLICKABLE_FLAGGED_TAGS = new Set([
  "div", "span", "p",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "li", "img", "svg", "section", "article", "label", "td", "th",
  "Card", "CardHeader", "CardContent", "Badge", "TableCell",
]);

const CLICKABLE_ATTR_NAMES = new Set(["onClick", "onDoubleClick"]);

/**
 * Lint a single in-memory source string. `fileName`'s extension (`.tsx` vs
 * anything else) selects the JSX-aware parser; comments are never visited
 * because only AST nodes are walked (`ts.forEachChild`), so a `// cap`
 * comment can never produce a finding.
 */
export function lintSource(
  source: string,
  fileName: string,
  options: CopyLintOptions = {},
): CopyFinding[] {
  const bannedWords = options.bannedWords ?? DEFAULT_BANNED_WORDS;
  const enabledRules = new Set<CopyRule>(options.rules ?? ALL_RULES);
  const scriptKind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    scriptKind,
  );

  const findings: CopyFinding[] = [];

  function lineOf(node: ts.Node): number {
    return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  }

  function addFinding(rule: CopyRule, node: ts.Node, text: string): void {
    if (!enabledRules.has(rule)) return;
    findings.push({ rule, line: lineOf(node), text });
  }

  function isModuleSpecifier(node: ts.Node): boolean {
    const parent = node.parent;
    if (!parent) return false;
    if (ts.isImportDeclaration(parent) && parent.moduleSpecifier === node) return true;
    if (ts.isExportDeclaration(parent) && parent.moduleSpecifier === node) return true;
    return false;
  }

  function excludedAttrName(name: string): boolean {
    return name.startsWith("data-") || EXCLUDED_ATTR_NAMES.has(name);
  }

  /** True when `node` is the (direct or `{expr}`-wrapped) value of an excluded JSX attribute. */
  function isExcludedAttributeValue(node: ts.Node): boolean {
    const parent = node.parent;
    if (!parent) return false;
    if (ts.isJsxAttribute(parent) && parent.initializer === node) {
      return excludedAttrName(parent.name.getText(sourceFile));
    }
    if (
      ts.isJsxExpression(parent) &&
      parent.expression === node &&
      parent.parent &&
      ts.isJsxAttribute(parent.parent)
    ) {
      return excludedAttrName(parent.parent.name.getText(sourceFile));
    }
    return false;
  }

  function isWithin(node: ts.Node, ancestor: ts.Node): boolean {
    let current: ts.Node | undefined = node;
    while (current) {
      if (current === ancestor) return true;
      current = current.parent;
    }
    return false;
  }

  /** True when `node` sits among the arguments of a cn()/clsx()/cva() call. */
  function isClassHelperArgument(node: ts.Node): boolean {
    let current: ts.Node | undefined = node.parent;
    while (current) {
      if (ts.isCallExpression(current)) {
        const callee = current.expression;
        if (ts.isIdentifier(callee) && CLASS_HELPER_NAMES.has(callee.text)) {
          return current.arguments.some((arg) => isWithin(node, arg));
        }
        return false;
      }
      if (ts.isFunctionLike(current)) return false;
      current = current.parent;
    }
    return false;
  }

  function checkDisplayText(node: ts.Node, text: string): void {
    if (text.length === 0) return;
    if (isModuleSpecifier(node)) return;
    if (isExcludedAttributeValue(node)) return;
    if (isClassHelperArgument(node)) return;
    if (IDENTIFIER_LIKE.test(text)) return;

    if (bannedWords.test(text)) addFinding("banned-word", node, text);
    if (DOT_SEPARATOR_REGEX.test(text)) addFinding("dot-separator", node, text);
    if (GLYPH_ICON_REGEX.test(text)) addFinding("glyph-icon", node, text);
  }

  function checkMissingHyphen(node: ts.StringLiteral): void {
    if (!MISSING_HYPHEN_VALUES.has(node.text)) return;
    const parent = node.parent;
    if (!parent) return;

    // JSX attributes are never checked by this rule.
    if (ts.isJsxAttribute(parent) && parent.initializer === node) return;
    if (
      ts.isJsxExpression(parent) &&
      parent.expression === node &&
      parent.parent &&
      ts.isJsxAttribute(parent.parent)
    ) {
      return;
    }

    if (
      ts.isBinaryExpression(parent) &&
      parent.right === node &&
      (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      addFinding("missing-hyphen", node, node.text);
      return;
    }

    if (ts.isReturnStatement(parent) && parent.expression === node) {
      addFinding("missing-hyphen", node, node.text);
      return;
    }

    if (ts.isConditionalExpression(parent) && (parent.whenTrue === node || parent.whenFalse === node)) {
      const other = parent.whenTrue === node ? parent.whenFalse : parent.whenTrue;
      const otherIsPlusLiteral = ts.isStringLiteral(other) && other.text === "+";
      if (!otherIsPlusLiteral) {
        addFinding("missing-hyphen", node, node.text);
      }
    }
  }

  /** Extracts the single call expression an exempt arrow-function handler must consist of. */
  function extractSingleCall(body: ts.ConciseBody): ts.CallExpression | null {
    if (ts.isCallExpression(body)) return body;
    if (ts.isBlock(body) && body.statements.length === 1) {
      const stmt = body.statements[0];
      if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
        return stmt.expression;
      }
    }
    return null;
  }

  function isExemptClickHandler(attr: ts.JsxAttribute): boolean {
    const init = attr.initializer;
    if (!init || !ts.isJsxExpression(init) || !init.expression) return false;
    const expr = init.expression;
    if (!ts.isArrowFunction(expr)) return false;
    const call = extractSingleCall(expr.body);
    if (!call || !ts.isPropertyAccessExpression(call.expression)) return false;
    const methodName = call.expression.name.text;
    return methodName === "stopPropagation" || methodName === "focus";
  }

  function checkClickableNonButton(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement): void {
    const tagName = node.tagName.getText(sourceFile);
    if (!CLICKABLE_FLAGGED_TAGS.has(tagName)) return;

    for (const attr of node.attributes.properties) {
      if (!ts.isJsxAttribute(attr)) continue;
      const attrName = attr.name.getText(sourceFile);
      if (!CLICKABLE_ATTR_NAMES.has(attrName)) continue;
      if (isExemptClickHandler(attr)) continue;
      addFinding("clickable-non-button", node, `<${tagName} ${attrName}>`);
      break;
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isJsxText(node)) {
      const trimmed = node.text.trim();
      if (enabledRules.has("banned-word") || enabledRules.has("dot-separator") || enabledRules.has("glyph-icon")) {
        checkDisplayText(node, trimmed);
      }
    } else if (ts.isStringLiteral(node)) {
      if (enabledRules.has("banned-word") || enabledRules.has("dot-separator") || enabledRules.has("glyph-icon")) {
        checkDisplayText(node, node.text);
      }
      if (enabledRules.has("missing-hyphen")) checkMissingHyphen(node);
    } else if (ts.isNoSubstitutionTemplateLiteral(node)) {
      checkDisplayText(node, node.text);
    } else if (ts.isTemplateExpression(node)) {
      checkDisplayText(node.head, node.head.text);
      for (const span of node.templateSpans) {
        checkDisplayText(span.literal, span.literal.text);
      }
    } else if (
      enabledRules.has("clickable-non-button") &&
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
    ) {
      checkClickableNonButton(node);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return findings;
}

/** True when `optionsOrMap` is a per-file override map rather than a single shared options object. */
function isOverrideMap(
  optionsOrMap: CopyLintOptions | Record<string, CopyLintOptions> | undefined,
  paths: string[],
): optionsOrMap is Record<string, CopyLintOptions> {
  if (!optionsOrMap) return false;
  if ("bannedWords" in optionsOrMap || "rules" in optionsOrMap) return false;
  return paths.some((p) => p in optionsOrMap);
}

/**
 * Lint a list of repo-relative file paths, reading each from disk relative
 * to `process.cwd()`. Accepts either one `CopyLintOptions` applied to every
 * file, or a `Record<path, CopyLintOptions>` override map (any path not
 * present in the map uses the default empty options).
 */
export function lintFiles(
  repoRelativePaths: string[],
  optionsOrMap?: CopyLintOptions | Record<string, CopyLintOptions>,
): Record<string, CopyFinding[]> {
  const perFileMap = isOverrideMap(optionsOrMap, repoRelativePaths);
  const result: Record<string, CopyFinding[]> = {};

  for (const relPath of repoRelativePaths) {
    const absPath = path.resolve(process.cwd(), relPath);
    const source = fs.readFileSync(absPath, "utf-8");
    const options: CopyLintOptions = perFileMap
      ? (optionsOrMap[relPath] ?? {})
      : ((optionsOrMap as CopyLintOptions | undefined) ?? {});
    result[relPath] = lintSource(source, relPath, options);
  }

  return result;
}
