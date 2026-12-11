// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

export interface VcnStateSlice {
  vcnId: string;
  // The VCN's position in the scenario's cohort — matches the `vcn_<index>`
  // label the Scenario Builder uses. vcnId is the real runtime id and stays
  // that way for data correlation; use displayVcnId() for anything shown to
  // the user.
  cohortIndex: number | null;
  state: string;
  powerKw: number;
  meterPowerKw: number | null;
  energyKwh: number | null;
  setpointKw: number;
  envelope: { minKw: number; maxKw: number } | null;
  trackingError: number;
  lastOcppMessageType: string | null;
  lastOcppMessageTimestamp: string | null;
  errorCount: number;
  errorReason: string | null;
}

export interface FleetSnapshot {
  runId: string;
  status: string;
  elapsedSeconds: number;
  currentPhase: string;
  vcns: VcnStateSlice[];
  aggregates: {
    totalPowerKw: number;
    totalMeterPowerKw: number | null;
    totalSetpointKw: number;
    avgTrackingError: number;
    stateCounts: Record<string, number>;
    enrolledCount: number;
    totalCount: number;
    backpressureEventCount: number;
  };
  timestamp: string;
}

export interface OcppMessage {
  vcnId: string;
  direction: string;
  messageType: string;
  timestamp: string;
  payload: unknown;
}

export interface RunStartedEvent {
  runId: string;
  scenario: string;
  vcnCount: number;
}

export interface RunEndedEvent {
  runId: string;
  status: string;
  score?: number;
}
