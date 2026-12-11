// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Leaf types shared by the scenario-builder modules.
 *
 * `ScenarioBlock` lived in scenarioBuilder.ts, which imports `detectBuilderMode`
 * from builderMode.ts, which in turn needed `ScenarioBlock` back — the only
 * import cycle in the repo (F113). This module has no imports of its own, so it
 * can sit under both without closing the loop.
 *
 * scenarioBuilder.ts re-exports `ScenarioBlock`, so existing importers of it are
 * unaffected.
 */

export interface ScenarioBlock {
  /** Unique identifier */
  id: string;
  /** Canonical action name (e.g. "control.session.start") */
  action: string;
  /** Target VCN ID or "all" */
  target: string;
  /** Row identifier for dnd-timeline layout — same as target */
  rowId: string;
  /** Time span in millisecond offsets from scenario start */
  span: { start: number; end: number };
  /** Action-specific parameters */
  params: Record<string, unknown>;
  /** Human-readable label for display */
  label: string;
  /**
   * Discriminator computed by computeSmartSpans on import:
   * - 'marker': thin terminal event (session.start/stop, enroll/unenroll without
   *   a user-meaningful duration) — clamped to MARKER_WIDTH_MS.
   * - 'duration': block with a user-meaningful span (setpoint, envelope, or
   *   fleet-mode session.start with explicit duration_ms > MARKER_WIDTH_MS).
   *   Span is preserved through YAML round-trip.
   *
   * Metadata only — NOT serialized to YAML; recomputed on every import.
   */
  blockKind?: 'marker' | 'duration';
}
