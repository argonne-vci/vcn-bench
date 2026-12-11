# Scorecard Contract

Version: 2.0.0

## Schema

```json
{
  "schema_version": "2.0",
  "run_id": "aaa4d880-c175-4d92-a0c9-9f26b542bba1",
  "generated_at": "2026-06-30T00:00:00.000Z",
  "overall": "PASS",
  "overall_status": "All categories passed",
  "categories": {
    "reliability": {
      "status": "PASS",
      "uptime_pct": 100,
      "session_start_success_rate": 100,
      "session_stop_success_rate": 100,
      "auth_success_rate": 100
    },
    "responsiveness": {
      "status": "PASS",
      "data_exchange_latency_p50_s": 0.098,
      "data_exchange_latency_p95_s": 5.039
    },
    "fleet_performance": {
      "status": "PASS",
      "fleet_availability_pct": 99.21,
      "bid_fulfillment_pct": 96.62
    },
    "energy": {
      "status": "PASS",
      "meter_accuracy_pct": 100,
      "session_energy_throughput_kwh": 425.298
    },
    "interoperability": {
      "status": "PASS",
      "data_exchange_success_rate": 100,
      "schema_compliance_rate": 100,
      "protocol_conformance_pct": 100
    },
    "platform_health": {
      "status": "PASS",
      "scheduler_tick_drift_p99_ms": 2.1,
      "timing_fidelity_p99_ms": 2.1,
      "rss_peak_mb": 137,
      "safety_envelope_violations": 0
    }
  },
  "critical_failures": [],
  "warnings": [],
  "summary": {
    "pass": 6,
    "fail": 0,
    "warn": 0,
    "n/a": 0,
    "total": 6
  },
  "metrics": [
    {
      "name": "reliability",
      "status": "PASS",
      "value": null,
      "threshold": null,
      "unit": null,
      "reason": null,
      "details": {}
    }
  ]
}
```

## Overall Status

| Value | Meaning |
|---|---|
| `PASS` | All evaluated categories passed |
| `FAIL` | One or more categories failed |
| `WARN` | No failures, but one or more warnings |

## Categories

Six fixed categories, each with a `status` field plus category-specific sub-metrics.
A category returns `{ "status": "n/a" }` when no relevant telemetry exists.

| Category | Key sub-metrics |
|---|---|
| `reliability` | `uptime_pct`, `session_start_success_rate`, `session_stop_success_rate`, `auth_success_rate` |
| `responsiveness` | `data_exchange_latency_p50_s`, `data_exchange_latency_p95_s` |
| `fleet_performance` | `bid_fulfillment_pct`, `fleet_availability_pct`, `sustained_delivery_pct`, `rebound_severity_pct` |
| `energy` | `meter_accuracy_pct`, `session_energy_throughput_kwh` |
| `interoperability` | `data_exchange_success_rate`, `schema_compliance_rate`, `protocol_conformance_pct` |
| `platform_health` | `scheduler_tick_drift_p99_ms`, `rss_peak_mb`, `event_loop_lag_p99_ms`, `vcn_success_rate`, `safety_envelope_violations` |

See [Metrics](../metrics.md) for threshold definitions and sub-metric semantics.

## `metrics` Array

The `metrics` array is a flat list of category-level results kept for backwards compatibility with older tooling. Each entry mirrors the category status and includes `name`, `status`, `value`, `threshold`, `unit`, `reason`, `details`. Find detailed sub-metric values in the `categories` object above.

## `critical_failures`

List of category names with status `FAIL`. Empty array when all categories pass.
