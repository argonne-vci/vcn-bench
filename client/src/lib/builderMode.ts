// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Builder mode model — Fleet vs CSMS Injection.
 *
 * Plan 15-07 (FLEET-01 / FLEET-02 / FLEET-08): the scenario builder is being
 * reframed around two mental models:
 *
 *   - 'fleet'          → realistic VCN sessions (arrival/departure with
 *                        physics-driven power); the v1.2 default for new
 *                        scenarios.
 *   - 'csms-injection' → legacy authoring of CSMS setpoints/envelopes that
 *                        the runtime executes verbatim (the v1.1 model).
 *
 * This module is intentionally pure: no React, no DOM, no IO. It exposes:
 *
 *   - the BuilderMode union,
 *   - the DEFAULT_BUILDER_MODE constant (consumed by BLANK_STATE in
 *     pages/scenarios/builder.tsx), and
 *   - detectBuilderMode(blocks), called by yamlToBuilderState when the new
 *     `builder_mode` top-level YAML key is absent — i.e. when a v1.1-era
 *     scenario is opened in the v1.2 builder. The detection is the FLEET-08
 *     schema-stability gate: existing scenarios load unmodified, and any
 *     timeline containing a setpoint or envelope block resolves to
 *     'csms-injection' so the builder offers the right surface.
 */
import type { ScenarioBlock } from "./scenarioTypes.js";

export type BuilderMode = "fleet" | "csms-injection";

export const DEFAULT_BUILDER_MODE: BuilderMode = "fleet";

/**
 * Derive a BuilderMode from the timeline alone.
 *
 * Heuristic: a scenario that authors any CSMS setpoint or envelope block is,
 * by construction, a CSMS Injection scenario — those are exactly the blocks
 * that have no analogue in Fleet mode. Otherwise (empty timeline,
 * session-only timeline, or program enroll/unenroll only) fall back to the
 * 'fleet' default.
 */
export function detectBuilderMode(blocks: ScenarioBlock[]): BuilderMode {
  const hasInjection = blocks.some(
    (b) => b.action === "control.setpoint" || b.action === "control.envelope",
  );
  return hasInjection ? "csms-injection" : DEFAULT_BUILDER_MODE;
}
