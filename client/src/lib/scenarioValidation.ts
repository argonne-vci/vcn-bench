// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Scenario Builder - inline validation for builder state.
 * Pure function with no side effects.
 */
import type { BuilderState, ScenarioBlock } from "./scenarioBuilder.js";
import { isValidNominalVoltage, nominalVoltageList } from "@shared/voltage";

export interface ValidationError {
  blockId: string;
  message: string;
  severity: "error" | "warning";
}

/**
 * Validate properties-panel fields per D-09 rules.
 * Uses blockId="properties" sentinel so the UI can filter these from block errors.
 */
function validateProperties(state: BuilderState): ValidationError[] {
  const errors: ValidationError[] = [];
  const PROP_ID = "properties";

  // VCN count: 1–2000 integer (D-09, T-29-02-03)
  if (!Number.isInteger(state.vcnCount) || state.vcnCount < 1 || state.vcnCount > 2000) {
    errors.push({
      blockId: PROP_ID,
      message: "VCN count must be an integer between 1 and 2000",
      severity: "error",
    });
  }

  // CSMS URL: must start with ws:// or wss:// (D-09, T-29-02-02)
  if (!state.csmsUrl.startsWith("ws://") && !state.csmsUrl.startsWith("wss://")) {
    errors.push({
      blockId: PROP_ID,
      message: "CSMS URL must start with ws:// or wss://",
      severity: "error",
    });
  }

  // Sample interval: 50–300000 ms (D-09)
  if (
    !Number.isFinite(state.sampleIntervalMs) ||
    state.sampleIntervalMs < 50 ||
    state.sampleIntervalMs > 300000
  ) {
    errors.push({
      blockId: PROP_ID,
      message: "Meter interval must be between 0.05 s and 300 s",
      severity: "error",
    });
  }

  // Physics sample interval: 50 ms floor
  if (
    !Number.isFinite(state.physicsSampleIntervalMs) ||
    state.physicsSampleIntervalMs < 50
  ) {
    errors.push({
      blockId: PROP_ID,
      message: "Physics sample interval must be ≥ 50 ms",
      severity: "error",
    });
  }

  // Duration: positive integer ms or null (D-09, T-29-02-04)
  if (
    state.durationMs !== null &&
    (!Number.isFinite(state.durationMs) || state.durationMs <= 0)
  ) {
    errors.push({
      blockId: PROP_ID,
      message: "Duration must be a positive number (s), or leave blank to infer from timeline",
      severity: "error",
    });
  }

  // Seed: integer or null (D-09)
  if (state.seed !== null && !Number.isInteger(state.seed)) {
    errors.push({
      blockId: PROP_ID,
      message: "Seed must be an integer, or leave blank for random",
      severity: "error",
    });
  }

  // Site cap: positive number or null
  if (state.siteCapKw !== null && (!Number.isFinite(state.siteCapKw) || state.siteCapKw <= 0)) {
    errors.push({
      blockId: PROP_ID,
      message: "Site limit must be a positive number (kW), or leave blank to skip",
      severity: "error",
    });
  }

  // Nominal voltage: required. The list lives in @shared/voltage so the builder,
  // the validator, the picker and the server cannot disagree — this copy was
  // once missing 480, so a 480 V scenario the server accepts was flagged as an
  // error here and had no option in the picker (F133).
  if (!isValidNominalVoltage(state.nominalVoltageV)) {
    errors.push({
      blockId: PROP_ID,
      message: `Nominal site voltage is required — select ${nominalVoltageList()} Vrms`,
      severity: "error",
    });
  }

  return errors;
}

/**
 * Validate builder state and return a list of validation errors.
 *
 * @param state - The builder state to validate
 * @param evModelConfig - Optional map of target → { maxPowerKw } for range checks
 */
export function validateBuilderState(
  state: BuilderState,
  evModelConfig?: Record<string, { maxPowerKw: number }>
): ValidationError[] {
  const errors: ValidationError[] = [...validateProperties(state)];

  // Group blocks by rowId for per-VCN checks
  const byRow = new Map<string, ScenarioBlock[]>();
  for (const block of state.blocks) {
    if (!byRow.has(block.rowId)) byRow.set(block.rowId, []);
    byRow.get(block.rowId)!.push(block);
  }

  for (const [_rowId, rowBlocks] of byRow) {
    const sorted = [...rowBlocks].sort((a, b) => a.span.start - b.span.start);

    // Find all session.start and session.stop blocks
    const starts = sorted.filter((b) => b.action === "control.session.start");
    const stops = sorted.filter((b) => b.action === "control.session.stop");

    // 1. Check for overlapping session.start blocks
    for (let i = 0; i < starts.length - 1; i++) {
      const current = starts[i];
      const next = starts[i + 1];
      // Overlapping if next.start < current.end
      if (next.span.start < current.span.end) {
        errors.push({
          blockId: next.id,
          message: `Overlapping session.start blocks on target "${next.target}" - sessions cannot overlap`,
          severity: "error",
        });
      }
    }

    // 2. Check for control.setpoint or control.envelope after session.stop
    for (const stop of stops) {
      for (const block of rowBlocks) {
        if (
          (block.action === "control.setpoint" ||
            block.action === "control.envelope") &&
          block.span.start > stop.span.start
        ) {
          errors.push({
            blockId: block.id,
            message: `"${block.action}" appears after session.stop for target "${block.target}" - cannot send control commands after session ends`,
            severity: "error",
          });
        }
      }
    }
  }

  // 3. Warn when a global session.start (target="all") coexists with per-VCN
  //    session.start blocks. The global marker fires all VCNs simultaneously at
  //    t=0, overwhelming the event loop and making the per-VCN staggered blocks
  //    fire 60–90 seconds late. Click the thin "Start" pin at t=0 to delete it.
  const globalSessionStart = state.blocks.find(
    (b) => b.action === "control.session.start" && b.target === "all"
  );
  const hasPerVcnSessionStart = state.blocks.some(
    (b) => b.action === "control.session.start" && b.target !== "all"
  );
  if (globalSessionStart && hasPerVcnSessionStart) {
    errors.push({
      blockId: globalSessionStart.id,
      message:
        'Global "Session Start (all)" conflicts with per-VCN session blocks — the global marker fires all sessions simultaneously at t=0, delaying per-VCN starts by 60–90 s. Delete the thin "Start" pin at t=0.',
      severity: "warning",
    });
  }

  // 4. Check per-block param requirements and range validation
  for (const block of state.blocks) {
    // Missing required params
    if (block.action === "control.setpoint") {
      if (block.params.kw == null && block.params.setpoint_kw == null) {
        errors.push({
          blockId: block.id,
          message: `control.setpoint block is missing required "kw" param`,
          severity: "error",
        });
      }
    }

    if (block.action === "control.envelope") {
      if (block.params.max_kw == null || block.params.min_kw == null) {
        errors.push({
          blockId: block.id,
          message: `control.envelope block is missing required "max_kw" and/or "min_kw" params`,
          severity: "error",
        });
      }
    }

    // Range check against EV model config
    if (evModelConfig && block.action === "control.setpoint") {
      const modelKey = block.target in evModelConfig ? block.target : "all";
      const model = evModelConfig[modelKey];
      if (model) {
          const kw = (block.params.kw ?? block.params.setpoint_kw) as number | undefined;
        if (kw != null && kw > model.maxPowerKw) {
          errors.push({
            blockId: block.id,
            message: `Setpoint ${kw}kW exceeds model maxPowerKw (${model.maxPowerKw}kW) for target "${block.target}"`,
            severity: "error",
          });
        }
      }
    }
  }

  return errors;
}
