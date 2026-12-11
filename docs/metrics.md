# Metrics

VCN-BENCH computes six scorecard categories from a run's telemetry events and writes the scorecard to `metrics/scorecard.json` at run completion.

## Categories

### 1. Reliability

Measures whether the CSMS accepted and confirmed all OCPP session traffic.

| Sub-metric | Description | PASS threshold |
|---|---|---|
| `uptime_pct` | Fraction of time the fleet was in a healthy operational state | ≥95% |
| `session_start_success_rate` | StartTransaction confirmations / attempts | 100% |
| `session_stop_success_rate` | StopTransaction confirmations / attempts | 100% |
| `auth_success_rate` | Authorize confirmations / attempts | 100% |

### 2. Responsiveness

Measures CSMS round-trip latency and ramp-to-setpoint timing.

| Sub-metric | Description | PASS threshold |
|---|---|---|
| `data_exchange_latency_p50_s` | Median RTT for OCPP message/response pairs | informational |
| `data_exchange_latency_p95_s` | P95 RTT | ≤10s |

### 3. Fleet Performance

Measures curtailment fidelity and session stability.

**Curtailment scenarios (Opti-VGI / no explicit setpoint windows):**

| Sub-metric | Description | PASS threshold |
|---|---|---|
| `bid_fulfillment_pct` | Per-VCN power ≤ 1.05× envelope cap across all samples | ≥95% |
| `fleet_availability_pct` | Session stability after enrollment (see below) | informational only |

`fleet_availability_pct` is **informational only** in curtailment scenarios. `bid_fulfillment_pct` (site cap compliance) drives the category verdict instead, so the CitrineOS StartTransaction throughput ceiling cannot mask a clean curtailment signal.

> The "site cap" here is the cap the scenario **requested**. Whether it was dispatched to Opti-VGI is a separate fact, recorded per run in `run_manifest.json` as `site_limit_injection.status`. Check that field before reading any cap-relative metric as evidence of compliance; see `docs/contracts/run_manifest.md`.

**Setpoint scenarios (explicit `session.setpoint` timeline events):**

| Sub-metric | Description | PASS threshold |
|---|---|---|
| `bid_fulfillment_pct` | Fleet power / target fleet power per window | ≥95% |
| `sustained_delivery_pct` | Fraction of time-buckets where fleet power ≥ 95% of target | ≥90% |
| `fleet_availability_pct` | Session stability after enrollment (see below) | ≥95% |
| `rebound_severity_pct` | Post-constraint-release power spike vs baseline | ≤10% |
| `peak_load_reduction_pct` | Managed peak vs unmanaged baseline peak | informational |

#### Session Stability (`fleet_availability_pct`)

Measures session continuity among enrolled VCNs, independent of how quickly the CSMS processed StartTransactions.

**Algorithm:** The algorithm skips the enrollment ramp (it reflects CSMS throughput, not session correctness) and integrates the time-weighted availability **from the first snapshot where ≥90% of VCNs are enrolled** to run completion. A fleet that stays at 100% after enrollment scores ~100%; one that drops VCNs mid-run scores proportionally lower.

For a 1000-VCN run where enrollment takes 7.6 minutes but all VCNs hold their sessions, this metric scores ~99% rather than ~68% (which the full-run integral would report).

### 4. Energy

| Sub-metric | Description | PASS threshold |
|---|---|---|
| `meter_accuracy_pct` | Physics model energy vs MeterValues energy | ≥98% |
| `session_energy_throughput_kwh` | Total energy delivered across all sessions | >0 |

### 5. Interoperability

| Sub-metric | Description | PASS threshold |
|---|---|---|
| `data_exchange_success_rate` | Fraction of OCPP messages confirmed by CSMS | ≥95% |
| `schema_compliance_rate` | Fraction of messages passing OCPP 1.6J schema | 100% |
| `protocol_conformance_pct` | VCNs that completed expected StartTransaction sequence | 100% |

### 6. Platform Health

Measures VCN-BENCH's own scheduler and memory health, separate from CSMS behaviour.

| Sub-metric | Description | PASS threshold |
|---|---|---|
| `scheduler_tick_drift_p99_ms` | P99 wall-clock drift of the DeterministicScheduler tick loop | <5ms |
| `timing_fidelity_p99_ms` | Back-compat alias for `scheduler_tick_drift_p99_ms` | <5ms |
| `rss_peak_mb` | Peak RSS memory of the VCN-BENCH process | <512MB |
| `event_loop_lag_p99_ms` | P99 Node.js event loop lag | <50ms |
| `vcn_success_rate` | Fraction of VCNs that completed without error | ≥99% |
| `safety_envelope_violations` | Power events exceeding envelope bounds (hard FAIL if > 0) | 0 |

Note: v1.3 removed `handler_dispatch_latency_p99_ms`. At 1000 VCNs the p99 reached 385 000 ms, reflecting CitrineOS StartTransaction throughput rather than platform health.

## Scorecard

See [Scorecard Contract](contracts/scorecard.md) for the JSON schema.
Overall status is the worst status across all categories. A category with no data returns `n/a` and does not affect the overall verdict.
