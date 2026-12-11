// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Hashing utilities for VCN-BENCH
 * Provides SHA-256 hashing for artifact integrity verification
 */

import { createHash } from 'crypto';
import { createReadStream } from 'fs';

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

export function sha256Json(obj) {
  const json = JSON.stringify(obj, Object.keys(obj).sort(), 2);
  return sha256(json);
}
