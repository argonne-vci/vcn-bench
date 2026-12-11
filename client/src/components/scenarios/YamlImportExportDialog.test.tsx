// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for YAML import/export dialog — round-trip fidelity.
 * Covers: paste YAML → parse → validate → re-export matches.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import React from "react";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { YamlImportDialog, YamlExportDialog } from "./YamlImportExportDialog.js";
import { builderStateToYaml, yamlToBuilderState } from "../../lib/scenarioBuilder.js";
import type { BuilderState } from "../../lib/scenarioBuilder.js";
import type { ValidationError } from "../../lib/scenarioValidation.js";

// ─── Test YAML ───────────────────────────────────────────────────────────────

const VALID_YAML = `name: Test Scenario
version: "1.0"
description: A test
vcn_cohort:
  count: 2
  config: {}
timeline:
  - offset_ms: 0
    action: control.session.start
    target: all
  - offset_ms: 5000
    action: control.setpoint
    target: all
    params:
      kw: 22
  - offset_ms: 60000
    action: control.session.stop
    target: all
`;

const INVALID_YAML = `
  this is not: [valid yaml
    broken:
`;

afterEach(() => {
  cleanup();
  // Clear any Radix portal remnants
  document.body.innerHTML = "";
});

// ─── Import Dialog ───────────────────────────────────────────────────────────

describe("YamlImportDialog", () => {
  it("renders when open", () => {
    render(<YamlImportDialog open={true} onClose={vi.fn()} onImport={vi.fn()} />);
    expect(screen.getByText("Import YAML Scenario")).toBeInTheDocument();
  });

  it("Import button disabled when textarea empty", () => {
    render(<YamlImportDialog open={true} onClose={vi.fn()} onImport={vi.fn()} />);
    const importBtn = screen.getByRole("button", { name: "Import" });
    expect(importBtn).toBeDisabled();
  });

  it("parses valid YAML and calls onImport", async () => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    render(<YamlImportDialog open={true} onClose={vi.fn()} onImport={onImport} />);

    const textarea = screen.getByPlaceholderText("Paste YAML scenario content here...");
    await user.click(textarea);
    await user.paste(VALID_YAML);

    const importBtn = screen.getByRole("button", { name: "Import" });
    expect(importBtn).not.toBeDisabled();
    await user.click(importBtn);

    expect(onImport).toHaveBeenCalledOnce();
    const imported = onImport.mock.calls[0][0] as BuilderState;
    expect(imported.name).toBe("Test Scenario");
    expect(imported.vcnCount).toBe(2);
    expect(imported.blocks).toHaveLength(3);
    expect(imported.blocks[1].params.kw).toBe(22);
  });

  it("shows error on invalid YAML", async () => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    render(<YamlImportDialog open={true} onClose={vi.fn()} onImport={onImport} />);

    const textarea = screen.getByPlaceholderText("Paste YAML scenario content here...");
    await user.click(textarea);
    await user.paste(INVALID_YAML);
    await user.click(screen.getByRole("button", { name: "Import" }));

    expect(onImport).not.toHaveBeenCalled();
    await waitFor(() => {
      const errorEl = document.querySelector(".text-destructive");
      expect(errorEl).toBeTruthy();
    });
  });

  it("shows error when importing whitespace-only text", async () => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    render(<YamlImportDialog open={true} onClose={vi.fn()} onImport={onImport} />);

    const textarea = screen.getByPlaceholderText("Paste YAML scenario content here...");
    await user.click(textarea);
    await user.type(textarea, "   ");
    await user.click(screen.getByRole("button", { name: "Import" }));

    expect(onImport).not.toHaveBeenCalled();
  });

  it("Cancel button calls onClose", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<YamlImportDialog open={true} onClose={onClose} onImport={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

// ─── Export Dialog ───────────────────────────────────────────────────────────

describe("YamlExportDialog", () => {
  const testState: BuilderState = {
    name: "Export Test",
    description: "desc",
    vcnCount: 3,
    startTime: 0,
    mode: "fleet",
    blocks: [
      {
        id: "b1",
        action: "control.session.start",
        target: "all",
        rowId: "all",
        span: { start: 0, end: 5000 },
        params: {},
        label: "Session Start",
      },
      {
        id: "b2",
        action: "control.setpoint",
        target: "all",
        rowId: "all",
        span: { start: 5000, end: 10000 },
        params: { kw: 30 },
        label: "Setpoint 30kW",
      },
    ],
    csmsUrl: "ws://localhost:9000",
    durationMs: null,
    seed: null,
    sampleIntervalMs: 1000,
      physicsSampleIntervalMs: 50,
      siteCapKw: null,
      skipScpWait: false,
      perVcnIdTag: false,
      authBasic: false,
      nominalVoltageV: 240,
      cbidPrefix: "VCN-BENCH",
      cbidOverrides: {},
  };

  it("renders YAML content in textarea", () => {
    render(
      <YamlExportDialog open={true} onClose={vi.fn()} state={testState} validationErrors={[]} />
    );
    expect(screen.getByText("Export YAML")).toBeInTheDocument();
    const textarea = screen.getByRole("textbox");
    expect(textarea).toHaveValue(builderStateToYaml(testState));
  });

  it("shows validation warning when errors exist", () => {
    const errors: ValidationError[] = [
      { blockId: "b1", message: "test error", severity: "error" },
    ];
    render(
      <YamlExportDialog open={true} onClose={vi.fn()} state={testState} validationErrors={errors} />
    );
    expect(screen.getByText(/1 validation error/)).toBeInTheDocument();
  });

  it("no validation warning when no errors", () => {
    render(
      <YamlExportDialog open={true} onClose={vi.fn()} state={testState} validationErrors={[]} />
    );
    expect(screen.queryByText(/validation error/)).not.toBeInTheDocument();
  });
});

// ─── Round-trip fidelity ─────────────────────────────────────────────────────

describe("YAML round-trip", () => {
  it("import → export preserves scenario structure (via dialog)", async () => {
    const user = userEvent.setup();
    let imported: BuilderState | null = null;

    render(
      <YamlImportDialog
        open={true}
        onClose={vi.fn()}
        onImport={(state) => { imported = state; }}
      />
    );

    const textarea = screen.getByPlaceholderText("Paste YAML scenario content here...");
    await user.click(textarea);
    await user.paste(VALID_YAML);
    await user.click(screen.getByRole("button", { name: "Import" }));

    expect(imported).not.toBeNull();
    const reExported = builderStateToYaml(imported!);

    expect(reExported).toContain("Test Scenario");
    expect(reExported).toContain("count: 2");
    expect(reExported).toContain("session.start");
    expect(reExported).toContain("kw: 22");
    expect(reExported).toContain("session.stop");
  });

  it("import → re-export → re-import yields same block count (pure)", () => {
    const state1 = yamlToBuilderState(VALID_YAML);
    const yaml2 = builderStateToYaml(state1);
    const state2 = yamlToBuilderState(yaml2);

    expect(state2.name).toBe(state1.name);
    expect(state2.vcnCount).toBe(state1.vcnCount);
    expect(state2.blocks.length).toBe(state1.blocks.length);
    for (let i = 0; i < state1.blocks.length; i++) {
      expect(state2.blocks[i].action).toBe(state1.blocks[i].action);
      expect(state2.blocks[i].target).toBe(state1.blocks[i].target);
      expect(state2.blocks[i].span.start).toBe(state1.blocks[i].span.start);
    }
  });
});
