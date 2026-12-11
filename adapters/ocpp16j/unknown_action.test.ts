// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F092 — `handleAction`'s `default` arm used to return `{ ok: true }` for any
 * unrecognised action. A typo'd action in a scenario YAML therefore ran as a
 * silent no-op and the run still scored as a pass. `vcn_runtime/vcn.js:138`
 * throws for the same situation, so the two dispatchers had opposite failure
 * policies; this locks in the matching one.
 *
 * No mock CSMS here on purpose: the `default` arm is reached before any I/O, so
 * the test needs no socket and no port allocation.
 */

import { describe, it, expect } from 'vitest';
import { Ocpp16jAdapter } from './index.js';
import { CanonicalActions } from '../../scenario/actions.js';

const vcn = { id: 'vcn_001' } as never;

describe('handleAction unknown-action policy', () => {
  it('throws on an unrecognised action instead of reporting success', async () => {
    const adapter = new Ocpp16jAdapter();
    // A plausible typo: the real action is `control.session.start`.
    await expect(adapter.handleAction(vcn, 'control.session.strt', {})).rejects.toThrow(
      'Unknown action: control.session.strt',
    );
  });

  it('uses the same message shape as the VCN dispatcher', async () => {
    // vcn_runtime/vcn.js:138 throws `Unknown action: ${action}`. Keeping the text
    // identical is the point of the fix — one policy, one message.
    const adapter = new Ocpp16jAdapter();
    await expect(adapter.handleAction(vcn, 'totally.made.up', {})).rejects.toThrow(
      /^Unknown action: totally\.made\.up$/,
    );
  });

  it('still treats setpoint and envelope as deliberate no-ops', async () => {
    // These are NOT unknown — the CSMS drives them, so the adapter has nothing to
    // send. Folding them into `default` would break every curtailment scenario.
    const adapter = new Ocpp16jAdapter();
    await expect(adapter.handleAction(vcn, CanonicalActions.CONTROL_SETPOINT, {})).resolves.toEqual({ ok: true });
    await expect(adapter.handleAction(vcn, CanonicalActions.CONTROL_ENVELOPE, {})).resolves.toEqual({ ok: true });
  });
});
