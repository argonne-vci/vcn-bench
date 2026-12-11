// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Adapter factory and configuration helpers for VCN-BENCH
 *
 * This module exposes two functions:
 *   - createAdapter: Instantiate the appropriate adapter by type with options.
 *   - getAdapterConfigFromScenario: Extract the adapter configuration from a
 *     resolved scenario object, providing sensible defaults when missing.
 */

import { createAdapter as createStubAdapter } from './stub/index.js';
import type { StubAdapterOptions, StubAdapter } from './stub/index.js';
import { createAdapter as createOcpp16jAdapter } from './ocpp16j/index.js';
import type { AdapterOptions, Ocpp16jAdapter } from './ocpp16j/index.js';

/**
 * Options accepted by the factory: the union of what each adapter understands.
 * Every member of both sides is optional, so an intersection is the accurate
 * type — a caller may pass either adapter's options and the unused keys are
 * simply ignored by the other. This is what surfaced F014: once the stub shim
 * declared `latencyMs`, `AdapterOptions` alone no longer type-checked.
 */
export type CreateAdapterOptions = AdapterOptions & StubAdapterOptions;

/**
 * What the factory can hand back (F091).
 *
 * This used to be declared `object`, so every TypeScript consumer had to cast
 * to `any` and then `typeof adapter.x === 'function'` its way to a method,
 * with the compiler checking nothing. A union of the two concrete adapters
 * gives real members back AND keeps the guards honest: `StubAdapter` really
 * does not implement `cleanup`, `configure`, `handleAction`, `shouldDeferStop`
 * or `setOnCommandRegistered` (see `adapters/stub/index.d.ts`), so those calls
 * still have to be guarded — the difference is that tsc now enforces it
 * instead of trusting the caller.
 *
 * Narrow with `in`, not `typeof`:
 *
 *   if ('cleanup' in adapter) await adapter.cleanup();
 *
 * `in` narrows a union; `typeof adapter.cleanup === 'function'` does not,
 * because the property does not exist on the `StubAdapter` arm at all.
 */
export type Adapter = StubAdapter | Ocpp16jAdapter;

/**
 * Create an adapter instance based on type and options.
 *
 * Overloaded so a literal type gives back the exact adapter with no narrowing
 * needed. A `string` variable still gets the union.
 *
 * @param type - The adapter type to instantiate ('stub' or 'ocpp16j').
 * @param options - Optional adapter configuration options.
 * @returns A new adapter instance.
 * @throws {Error} If an unsupported adapter type is provided.
 */
export function createAdapter(
  type: 'stub',
  options?: CreateAdapterOptions,
): StubAdapter;
export function createAdapter(
  type: 'ocpp16j',
  options?: CreateAdapterOptions,
): Ocpp16jAdapter;
export function createAdapter(
  type?: string,
  options?: CreateAdapterOptions,
): Adapter;
export function createAdapter(
  type: string = 'stub',
  options: CreateAdapterOptions = {},
): Adapter {
  switch (type) {
    case 'stub':
      // Both args are required: the JS signature is createAdapter(type, options),
      // so passing `options` alone bound it to `type` and left options at its
      // `{}` default — `latencyMs` was permanently 5 regardless of the scenario
      // (F014). `adapters/stub/index.d.ts` declared one parameter, which is why
      // tsc accepted it.
      return createStubAdapter('stub', options);
    case 'ocpp16j':
      return createOcpp16jAdapter('ocpp16j', options);
    default:
      throw new Error(`Unsupported adapter type: ${type}. Supported: stub, ocpp16j`);
  }
}

/**
 * Normalize adapter configuration from a resolved scenario.
 *
 * Scenarios may optionally specify an `adapter` field at the top level with
 * `type` and `options` keys. This helper returns a normalized object with a
 * `type` property and, if present and non-empty, an `options` property.
 *
 * @param resolvedScenario - A scenario that has been processed by resolveScenario().
 * @returns Normalized adapter configuration.
 */
export function getAdapterConfigFromScenario(resolvedScenario: unknown): {
  type: string;
  options?: Record<string, unknown>;
} {
  const scenario = resolvedScenario as Record<string, unknown> | null | undefined;
  const adapterSpec = scenario?.adapter as Record<string, unknown> | null | undefined;

  if (!adapterSpec) {
    return { type: 'stub' };
  }

  const type = (adapterSpec.type as string) || 'stub';
  const options = adapterSpec.options as Record<string, unknown> | undefined;

  if (options && Object.keys(options).length > 0) {
    return { type, options };
  }

  return { type };
}

/**
 * CBID-06: resolve the charge box identity each VCN will present, if the adapter
 * knows how. Returns null for adapters that have no identity concept (the stub),
 * so callers can record "unknown" rather than an empty list that reads as "none".
 */
export function resolveChargeBoxIdentities(
  adapter: unknown,
  vcns: Array<{ id: string; config?: { index?: number } }>,
): Array<{ index: number; vcn_id: string; charge_box_identity: string }> | null {
  const fn = (adapter as { getChargeBoxIdentities?: unknown })?.getChargeBoxIdentities;
  if (typeof fn !== 'function') return null;
  try {
    return (fn as (v: typeof vcns) => Array<{ index: number; vcn_id: string; charge_box_identity: string }>)
      .call(adapter, vcns);
  } catch {
    // Evidence collection must never be the thing that fails a run.
    return null;
  }
}
