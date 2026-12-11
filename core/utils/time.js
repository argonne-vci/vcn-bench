// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Time utilities for VCN-BENCH
 * Provides helpers for timestamp generation and formatting
 */

export function isoNow() {
  return new Date().toISOString();
}

export function timestampMs() {
  return Date.now();
}

export function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
  const mins = Math.floor(ms / 60000);
  const secs = ((ms % 60000) / 1000).toFixed(1);
  return `${mins}m ${secs}s`;
}

export function parseIso(isoString) {
  return new Date(isoString).getTime();
}
