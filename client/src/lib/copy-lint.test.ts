// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * copy-lint.test.ts — Phase 47 Plan 02 Task 2.
 *
 * Covers every positive and negative case in the plan's <behavior> block for
 * all five rules: banned-word, dot-separator, glyph-icon, missing-hyphen,
 * clickable-non-button.
 */
import { describe, it, expect } from "vitest";
import { lintSource, DEFAULT_BANNED_WORDS, CAP_ONLY_BANNED_WORDS } from "./copy-lint";

function rules(findings: ReturnType<typeof lintSource>): string[] {
  return findings.map((f) => f.rule);
}

describe("copy-lint: banned-word", () => {
  it("flags 'Site cap' in JSX text", () => {
    const src = `const X = () => <span>Site cap</span>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("banned-word");
  });

  it("flags 'First setpoint issued' in a label attribute", () => {
    const src = `const X = () => <Foo label="First setpoint issued" />;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings).filter((r) => r === "banned-word")).toHaveLength(1);
  });

  it("flags 'Large run was capped.' as a plain string literal", () => {
    const src = `const msg = "Large run was capped.";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("banned-word");
  });

  it("flags 'Requested cap' in a title attribute", () => {
    const src = `const X = () => <Foo title="Requested cap" />;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("banned-word");
  });

  it("does not flag dataKey='setpoint'", () => {
    const src = `const X = () => <Area dataKey="setpoint" />;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("banned-word");
  });

  it("does not flag the string 'control.setpoint'", () => {
    const src = `const actionType = "control.setpoint";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).not.toContain("banned-word");
  });

  it("does not flag obj.cap_kw (a property access, not display text)", () => {
    const src = `const x = obj.cap_kw;`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).not.toContain("banned-word");
  });

  it("does not flag data-testid='unverified-cap-banner'", () => {
    const src = `const X = () => <div data-testid="unverified-cap-banner" />;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("banned-word");
  });

  it("does not flag className='cap'", () => {
    const src = `const X = () => <div className="cap" />;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("banned-word");
  });

  it("does not flag an import path containing 'cap'", () => {
    const src = `import { Foo } from "./cap-thing";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).not.toContain("banned-word");
  });

  it("does not flag a '// cap' comment", () => {
    const src = `// cap\nconst x = 1;`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).not.toContain("banned-word");
  });

  it("CAP_ONLY_BANNED_WORDS: does not flag 'Add Setpoint block'", () => {
    const src = `const label = "Add Setpoint block";`;
    const findings = lintSource(src, "x.ts", { bannedWords: CAP_ONLY_BANNED_WORDS });
    expect(rules(findings)).not.toContain("banned-word");
  });

  it("CAP_ONLY_BANNED_WORDS: flags 'Setpoint cap'", () => {
    const src = `const label = "Setpoint cap";`;
    const findings = lintSource(src, "x.ts", { bannedWords: CAP_ONLY_BANNED_WORDS });
    expect(rules(findings)).toContain("banned-word");
  });

  it("DEFAULT_BANNED_WORDS is the default when no options passed", () => {
    expect(DEFAULT_BANNED_WORDS.test("cap")).toBe(true);
    expect(DEFAULT_BANNED_WORDS.test("setpoint")).toBe(true);
  });
});

describe("copy-lint: dot-separator", () => {
  it("flags a literal middle dot in JSX text", () => {
    const src = `const X = () => <span>a · b</span>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("dot-separator");
  });

  it("flags a literal &middot; entity in JSX text", () => {
    const src = `const X = () => <span>a &middot; b</span>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("dot-separator");
  });

  it("flags a middle dot inside a template literal", () => {
    const src = "const s = `${a} · ${b}`;";
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("dot-separator");
  });
});

describe("copy-lint: glyph-icon", () => {
  it("flags a bare ✕ in JSX text", () => {
    const src = `const X = () => <span>✕</span>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("glyph-icon");
  });

  it("flags a leading-space warning glyph string", () => {
    const src = `const s = " ⚠";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("glyph-icon");
  });

  it("flags 'Ramp↑'", () => {
    const src = `const s = "Ramp↑";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("glyph-icon");
  });

  it("flags the down-sort-arrow '↓'", () => {
    const src = `const s = "↓";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("glyph-icon");
  });

  it("flags the bidirectional-sort-arrow '↕'", () => {
    const src = `const s = "↕";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("glyph-icon");
  });

  it("does not flag '1.5×' (multiplier typography)", () => {
    const src = `const s = "1.5×";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).not.toContain("glyph-icon");
  });

  it("does not flag 'VCN → LMS' (prose arrow)", () => {
    const src = `const s = "VCN → LMS";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).not.toContain("glyph-icon");
  });

  it("does not flag 'Saving…' (ellipsis)", () => {
    const src = `const s = "Saving…";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).not.toContain("glyph-icon");
  });
});

describe("copy-lint: missing-hyphen", () => {
  it("flags the right operand of ??", () => {
    const src = `const s = x ?? "-";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("missing-hyphen");
  });

  it("flags a conditional branch whose other branch is not a '+' literal", () => {
    const src = `const s = cond ? a : "-";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("missing-hyphen");
  });

  it("flags the right operand of ||", () => {
    const src = `const s = a || "N/A";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("missing-hyphen");
  });

  it("flags the expression of a return statement", () => {
    const src = `function f() { return "-"; }`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).toContain("missing-hyphen");
  });

  it("does not flag a JSX attribute value", () => {
    const src = `const X = () => <input placeholder="-" />;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("missing-hyphen");
  });

  it("does not flag a conditional whose other branch IS a '+' literal", () => {
    const src = `const s = n < 0 ? "-" : "+";`;
    const findings = lintSource(src, "x.ts");
    expect(rules(findings)).not.toContain("missing-hyphen");
  });
});

describe("copy-lint: clickable-non-button", () => {
  it("flags <div onClick>", () => {
    const src = `const X = () => <div onClick={f}>hi</div>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("clickable-non-button");
  });

  it("flags <Card onClick>", () => {
    const src = `const X = () => <Card onClick={f} />;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("clickable-non-button");
  });

  it("flags <Badge onClick>", () => {
    const src = `const X = () => <Badge onClick={f} />;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("clickable-non-button");
  });

  it("flags <h2 onClick>", () => {
    const src = `const X = () => <h2 onClick={f}>hi</h2>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("clickable-non-button");
  });

  it("flags <p onClick>", () => {
    const src = `const X = () => <p onClick={f}>hi</p>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("clickable-non-button");
  });

  it("flags <th onClick>", () => {
    const src = `const X = () => <th onClick={f}>hi</th>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("clickable-non-button");
  });

  it("flags <div role='button' onClick>", () => {
    const src = `const X = () => <div role="button" onClick={f}>hi</div>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).toContain("clickable-non-button");
  });

  it("does not flag <button onClick>", () => {
    const src = `const X = () => <button onClick={f}>hi</button>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("clickable-non-button");
  });

  it("does not flag <Button onClick>", () => {
    const src = `const X = () => <Button onClick={f}>hi</Button>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("clickable-non-button");
  });

  it("does not flag <TableCell onClick={e => e.stopPropagation()}>", () => {
    const src = `const X = () => <TableCell onClick={(e) => e.stopPropagation()}>hi</TableCell>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("clickable-non-button");
  });

  it("does not flag focus-forwarding handlers", () => {
    const src = `const X = () => <div onClick={() => inputRef.current?.focus()}>hi</div>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("clickable-non-button");
  });

  it("does not flag <tr onClick> (row hit-area exemption)", () => {
    const src = `const X = () => <tr onClick={f}>hi</tr>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("clickable-non-button");
  });

  it("does not flag <TableRow onClick>", () => {
    const src = `const X = () => <TableRow onClick={f}>hi</TableRow>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("clickable-non-button");
  });

  it("does not flag <li onMouseDown> (wrong attribute name)", () => {
    const src = `const X = () => <li onMouseDown={f}>hi</li>;`;
    const findings = lintSource(src, "x.tsx");
    expect(rules(findings)).not.toContain("clickable-non-button");
  });
});

describe("copy-lint: finding shape", () => {
  it("every finding carries { rule, line, text } with a 1-based line number", () => {
    const src = `const X = () => (\n  <span>Site cap</span>\n);`;
    const findings = lintSource(src, "x.tsx");
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      expect(finding).toHaveProperty("rule");
      expect(finding).toHaveProperty("line");
      expect(finding).toHaveProperty("text");
      expect(finding.line).toBeGreaterThanOrEqual(1);
    }
    const bannedFinding = findings.find((f) => f.rule === "banned-word");
    expect(bannedFinding?.line).toBe(2);
  });
});
