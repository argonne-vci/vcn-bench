// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Telemetry Event Types for VCN-BENCH
 * Re-exports event types from contracts for convenience
 */

export {
  EventTypes,
  createTelemetryEvent,
  createScheduledEvent,
  createExecutedEvent,
  createAdapterSentEvent,
  createAdapterReceivedEvent,
  validateTelemetryEvent
} from '../core/contracts/telemetry_events.js';
