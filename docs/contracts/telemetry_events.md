# Telemetry Events Contract

Version: 1.0.0

## Format

Events are stored in JSONL format (one JSON object per line).

## Base Event Schema

```json
{
  "schema_version": "1.0.0",
  "event_id": "evt_<timestamp>_<sequence>",
  "event_type": "runtime.event_scheduled",
  "run_id": "run_xxx",
  "vcn_id": "vcn_xxx",
  "ts": {
    "iso": "2024-01-01T00:00:00.000Z",
    "logical_s": 1704067200.0
  },
  "severity": "info",
  "source": {
    "module": "scheduler"
  },
  "payload": {}
}
```

## Event Types

### runtime.run_started

Emitted when a run begins.

```json
{
  "payload": {
    "scenario_name": "basic_session",
    "seed": 12345
  }
}
```

### runtime.run_completed

Emitted when a run ends.

```json
{
  "payload": {
    "status": "completed",
    "total_events": 50
  }
}
```

### runtime.event_scheduled

Emitted when an event is added to the scheduler.

```json
{
  "payload": {
    "scheduled_time": "2024-01-01T00:00:00.100Z",
    "sequence_number": 0,
    "target_event_type": "connect"
  }
}
```

### runtime.event_executed

Emitted when a scheduled event is executed.

```json
{
  "payload": {
    "scheduled_time": "2024-01-01T00:00:00.100Z",
    "actual_time": "2024-01-01T00:00:00.105Z",
    "error_ms": 5,
    "target_event_type": "connect"
  }
}
```

### vcn.state_transition

Emitted when a VCN transitions between states.

```json
{
  "payload": {
    "from_state": "idle",
    "to_state": "connecting",
    "reason": "initiating connection"
  }
}
```

### adapter.msg_sent / adapter.msg_received

Emitted for adapter messages. The adapter redacts payloads.

```json
{
  "payload": {
    "message_type": "BootNotification",
    "redaction": {
      "mode": "partial"
    },
    "payload_redacted": {
      "chargePointVendor": "VCN-BENCH",
      "idTag": "[REDACTED]"
    },
    "payload_size_bytes": 150
  }
}
```

### assertion.pass / assertion.fail

Emitted when the scheduler evaluates an assertion.

```json
{
  "payload": {
    "assertion_id": "timing.max_error_ms",
    "assertion_type": "timing.max_error_ms",
    "scope": "fleet",
    "result": "pass",
    "details": {
      "p95_ms": 25.0,
      "threshold_ms": 50
    }
  }
}
```

## Redaction

Redaction removes these fields from adapter payloads:
- password
- token
- secret
- key
- auth
- credential
- idTag

Redaction replaces each value with `"[REDACTED]"`.
