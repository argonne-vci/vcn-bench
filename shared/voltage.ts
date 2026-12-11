// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * The site line voltages this platform accepts — one list, one place.
 *
 * Voltage is a per-run property. The user picks it from the dropdown on the run
 * page; it travels as `model.nominal_voltage_v` and reaches the adapter, the
 * physics simulators and every A→kW conversion. It is NOT a constant, and code
 * that hardcodes one is a bug (see F147, where the preview chart ignored the
 * dropdown and always drew at 240 V).
 *
 * F133 — this list previously existed in five places that had to agree and had
 * no way to: `server/bridge.ts`, `server/preview.ts`, `client/src/lib/
 * scenarioBuilder.ts`, `client/src/lib/scenarioValidation.ts`, and five
 * hardcoded `<SelectItem>`s in `PropertiesPanel.tsx`. Adding a voltage meant
 * finding all five; missing the dropdown meant a value nobody could select,
 * missing the bridge meant one the server would reject after the user chose it.
 */

/**
 * Accepted nominal line voltages (Vrms), ascending.
 *
 * North American service levels. 230 V is deliberately absent: it is the EU
 * single-phase value, and a bare 230 in an A→kW path here is a regression
 * marker, not a supported configuration. Worked example at the 240 V default —
 * 16 A → 3.84 kW, not the 3.68 kW you get at 230 V.
 */
export const NOMINAL_VOLTAGES = [120, 208, 240, 277, 480] as const;

export type NominalVoltage = (typeof NOMINAL_VOLTAGES)[number];

/** Fast membership check for the hot paths. */
const VOLTAGE_SET: ReadonlySet<number> = new Set(NOMINAL_VOLTAGES);

/**
 * Default when a scenario declares no voltage: NA L2 split-phase.
 *
 * A fallback, not "the" voltage. The bridge REJECTS an out-of-range value
 * rather than falling back, because a real run must not produce evidence at a
 * voltage nobody chose; only the preview degrades to this.
 */
export const DEFAULT_NOMINAL_VOLTAGE_V: NominalVoltage = 240;

/** True when `v` is a voltage this platform will run at. */
export function isValidNominalVoltage(v: unknown): v is NominalVoltage {
  return typeof v === "number" && VOLTAGE_SET.has(v);
}

/** Human-readable list for error messages, e.g. "120, 208, 240, 277, 480". */
export function nominalVoltageList(): string {
  return NOMINAL_VOLTAGES.join(", ");
}
