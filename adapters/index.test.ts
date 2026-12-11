// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from 'vitest';
import { createAdapter, getAdapterConfigFromScenario } from './index.ts';
import { StubAdapter } from './stub/index.js';

/**
 * Coverage for the adapter factory (F014).
 *
 * `adapters/stub/index.js` exports `createAdapter(type, options)` — type first.
 * The factory used to call it as `createStubAdapter(options)`, binding the
 * options object to `type` and leaving options at its `{}` default, so
 * `latencyMs` was permanently 5 no matter what the scenario asked for. It
 * compiled because the shim declared a single-parameter `createAdapter`.
 */
describe('createAdapter — stub option plumbing (F014)', () => {
  it('passes latencyMs through to the StubAdapter', () => {
    // F091: no cast needed any more — the 'stub' overload returns StubAdapter.
    const adapter = createAdapter('stub', { latencyMs: 250 });

    expect(adapter).toBeInstanceOf(StubAdapter);
    // Fails pre-fix: the options object was consumed as `type` and latencyMs
    // fell back to the constructor default of 5.
    expect(adapter.latencyMs).toBe(250);
  });

  it('still defaults latencyMs to 5 when no options are given', () => {
    const adapter = createAdapter('stub');
    expect(adapter.latencyMs).toBe(5);
  });

  it('defaults to the stub adapter when no type is given', () => {
    expect(createAdapter()).toBeInstanceOf(StubAdapter);
  });

  it('throws on an unsupported adapter type', () => {
    expect(() => createAdapter('modbus')).toThrow(/Unsupported adapter type: modbus/);
  });
});

describe('getAdapterConfigFromScenario', () => {
  it('defaults to stub when the scenario has no adapter block', () => {
    expect(getAdapterConfigFromScenario({})).toEqual({ type: 'stub' });
    expect(getAdapterConfigFromScenario(null)).toEqual({ type: 'stub' });
    expect(getAdapterConfigFromScenario(undefined)).toEqual({ type: 'stub' });
  });

  it('omits options entirely when the block declares an empty options object', () => {
    const config = getAdapterConfigFromScenario({ adapter: { type: 'ocpp16j', options: {} } });
    expect(config).toEqual({ type: 'ocpp16j' });
    expect('options' in config).toBe(false);
  });

  it('carries non-empty options through', () => {
    expect(
      getAdapterConfigFromScenario({
        adapter: { type: 'ocpp16j', options: { csms_url: 'ws://example:8092' } },
      }),
    ).toEqual({ type: 'ocpp16j', options: { csms_url: 'ws://example:8092' } });
  });

  it('falls back to stub when the adapter block omits a type', () => {
    expect(getAdapterConfigFromScenario({ adapter: { options: { latencyMs: 1 } } })).toEqual({
      type: 'stub',
      options: { latencyMs: 1 },
    });
  });
});

/**
 * F091 — the factory used to be declared `: object`, so every TypeScript caller
 * cast to `any` and duck-typed its way to a method with the compiler checking
 * nothing. These pin the runtime half of the new contract; the type half is
 * enforced by `npm run check`, which now fails on an unguarded `adapter.cleanup()`.
 */
describe('createAdapter — return contract (F091)', () => {
  it('the stub really does lack the five members the OCPP adapter has', () => {
    const stub = createAdapter('stub');

    // This asymmetry is the whole reason the guards exist. If the stub ever
    // grows these, update adapters/stub/index.d.ts too — the shim is the type
    // system's only view of that JS module.
    for (const member of ['cleanup', 'configure', 'handleAction', 'shouldDeferStop', 'setOnCommandRegistered']) {
      expect(member in stub).toBe(false);
    }
  });

  it('the ocpp16j adapter has all five, so `in` narrowing reaches them', () => {
    const ocpp = createAdapter('ocpp16j', { csmsUrl: 'ws://127.0.0.1:1/never-connected' });

    for (const member of ['cleanup', 'configure', 'handleAction', 'shouldDeferStop', 'setOnCommandRegistered']) {
      expect(member in ocpp).toBe(true);
    }
  });

  it('both arms share the three members every caller uses unguarded', () => {
    // bridge.ts and scale-test.ts call these with no guard at all. If either
    // adapter dropped one, that would be a runtime crash, not a type error,
    // because they are called through the union.
    for (const adapter of [createAdapter('stub'), createAdapter('ocpp16j', { csmsUrl: 'ws://127.0.0.1:1/never-connected' })]) {
      expect(typeof adapter.setTelemetryWriter).toBe('function');
      expect(typeof adapter.setRunId).toBe('function');
      expect(typeof adapter.setClock).toBe('function');
    }
  });
});
