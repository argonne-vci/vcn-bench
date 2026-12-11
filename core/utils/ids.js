// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ID generation utilities for VCN-BENCH
 * Provides deterministic and random ID generators
 */

import { createHash, randomBytes } from 'crypto';

let globalSequence = 0;

export function generateRunId(seed) {
  const timestamp = Date.now().toString(36);
  const seedPart = seed !== undefined ? seed.toString(36) : randomBytes(4).toString('hex');
  return `run_${timestamp}_${seedPart}`;
}

export function generateEventId(prefix = 'evt') {
  globalSequence++;
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}_${globalSequence.toString(36).padStart(4, '0')}`;
}

export function generateVcnId(index, seed) {
  if (seed !== undefined) {
    const hash = createHash('sha256')
      .update(`vcn_${seed}_${index}`)
      .digest('hex')
      .slice(0, 8);
    return `vcn_${hash}`;
  }
  return `vcn_${randomBytes(4).toString('hex')}`;
}

export function resetSequence() {
  globalSequence = 0;
}
