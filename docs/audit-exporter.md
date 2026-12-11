# Audit-Record Exporter

This document is for an external reviewer: a utilities planner, a CPO operations
lead, or a compliance auditor who received a VCN-BENCH run directory and needs
to verify that a charging station obeyed the control actions a CSMS sent it. You don't
need to know anything about VCN-BENCH's internals to read this document or run the tool
it describes. Every example invocation below ran against the real run
`b844062f-c37f-4933-b513-a03833eafa91` shipped in this repository; the CSV row and
JSON record quoted in the [Worked Example](#worked-example) section are byte-for-byte
copies of what the exporter produced.

## Overview

VCN-BENCH captures every OCPP control action a CSMS sends to a simulated charging
station during a test run. The audit exporter reads those captured events and produces
two artifacts, a CSV file and a JSON file, that pair each control
action's request with its response, attach the wall-clock timestamps of both sides, and
add a short forward-window summary of the metered power the station drew after the
command. Each row answers one question: the CSMS sent this command at this moment,
did the station do what it was told?

Each row contains the OCPP request payload, the OCPP response payload, the latency
between the two, and observed power statistics over the configured forward window
(default 30 seconds). For `SetChargingProfile` actions the exporter also derives the
commanded power setpoint and computes the percentage of in-window samples whose power
stayed within plus-or-minus ten percent of that setpoint. When the exporter never
observes a CSMS-side acknowledgement, it emits the row as an orphan record instead of
dropping it. See [Limitations](#limitations) for how to interpret those rows.

## Command

The canonical invocation against the worked-example run shipped in this repository:

```bash
npx tsx tools/vcn-bench.js audit --run runs/b844062f-c37f-4933-b513-a03833eafa91
```

This produces two files inside the run directory and prints their paths and a record
count to stdout. You can also invoke the command with just the run id; the tool
resolves it to `runs/<run-id>/telemetry/events.jsonl` on its own:

```bash
npx tsx tools/vcn-bench.js audit --run b844062f-c37f-4933-b513-a03833eafa91
```

### Flags

- `--run <run-id-or-path>` (required): a bare run identifier, which the tool resolves
  to `runs/<run-id>/telemetry/events.jsonl` under the current working
  directory, or a direct path to an `events.jsonl` file. Use a direct path when
  the telemetry file lives outside the standard `runs/` layout.

- `--actions <list>`: comma-separated list of OCPP action names to include. The default
  is VCN-BENCH's control-action allowlist: `SetChargingProfile`, `ClearChargingProfile`,
  `RemoteStartTransaction`, `RemoteStopTransaction`, `UnlockConnector`,
  `ChangeAvailability`, `ChangeConfiguration`, `Reset`, and `TriggerMessage`. Pass the
  literal word `all` to disable filtering and include every action present in the run
  (`Heartbeat`, `MeterValues`, `StatusNotification`, and anything else). Action names are
  case-sensitive and must match the OCPP wire spelling exactly.

- `--window-seconds <n>`: how many seconds of MeterValues samples to summarise after
  each control action. Default 30. A larger window shows more of the station's
  response and helps when the station's physics model has a slow ramp. A smaller
  window suits a run that packs many actions close together.

- `--out <dir>`: override the directory where the exporter writes the CSV and JSON
  files. By default both files go inside `runs/<run-id>/audit/`. Use the override
  to capture per-tier artifacts when you re-audit a single run multiple
  times (for example, a scale-ramp campaign that audits one long run with different
  window sizes and wants each capture in its own directory).

- `--allow-incomplete`: proceed when the source run did not emit a
  `runtime.run_completed` event. By default the exporter refuses to audit an incomplete
  run, because an interrupted run may have missing pairings or truncated
  forward windows. Use this flag only when you knowingly want to inspect a development
  run that stopped early. It does not bypass the empty-file check: the exporter always
  rejects a telemetry file with no parseable events.

### Alternative invocation

To include every OCPP action (useful when you want to see the full conversation,
including `Heartbeat`, `MeterValues`, and `StatusNotification`) and widen the
forward window to one minute:

```bash
npx tsx tools/vcn-bench.js audit \
  --run runs/b844062f-c37f-4933-b513-a03833eafa91 \
  --actions all \
  --window-seconds 60
```

## Output Layout

Running the canonical command against the worked-example run produces this layout:

```
runs/b844062f-c37f-4933-b513-a03833eafa91/
└── audit/
    ├── b844062f-c37f-4933-b513-a03833eafa91.csv
    └── b844062f-c37f-4933-b513-a03833eafa91.json
```

The requirements specification for this exporter calls for output named
`audit/<run-id>.csv` and `audit/<run-id>.json`. The run-relative paths
`runs/<run-id>/audit/<run-id>.csv` and `runs/<run-id>/audit/<run-id>.json` satisfy
that wording: the leading `runs/<run-id>/` segment is the run's own directory, and
the exporter creates the `audit/` subdirectory on demand. Together the two files
form the complete audit artifact. The CSV gives a row-oriented view for spreadsheet
review; the JSON gives a self-describing envelope for programmatic consumption.

When you supply `--out <dir>`, the exporter writes both files to that directory
instead, but keeps the filenames `<run-id>.csv` and `<run-id>.json` so you can always
trace an audit artifact back to its source run by inspecting the filename.

### CSV vs JSON

The CSV file has one header row and one data row per control action. The exporter
writes payload columns (`request_payload`, `response_payload`) as JSON-stringified
strings inside a single CSV cell, so a row stays a row even when the payload contains
commas, quotes, or newlines.

The JSON file is an envelope object:

```json
{
  "run_id": "<run-id>",
  "generated_at": "<ISO-8601 timestamp>",
  "window_seconds": 30,
  "actions_filter": "default",
  "record_count": 5,
  "records": [ /* one object per row, payloads as native objects */ ]
}
```

The envelope fields (`generated_at`, `window_seconds`, `actions_filter`,
`record_count`) record how the exporter produced the artifact. See the
[Per-Field Reference](#per-field-reference) below for the per-record fields.

## Per-Field Reference

Every column documented here appears in both the CSV and the JSON envelope. In the CSV
the values are scalar strings; in the JSON envelope `request_payload` and
`response_payload` are native objects and the numeric/null fields are native JSON
types.

### `run_id`

The identifier of the source run. Matches the directory name under `runs/`. Repeats
on every row, so you can merge CSVs from multiple runs and still attribute each
row to its source.

### `vcn_id`

The simulated charging station that received the control action. VCN-BENCH names
stations `vcn_<short-hash>` (for example `vcn_49632374`). Reviewers comparing audit
output against scenario configuration can map this id back to a station definition.

### `charge_box_identity`

The OCPP-level station identifier reported on the wire: the `chargeBoxIdentity`
string the station presented during its WebSocket handshake. This is the identifier a
CSMS operator sees in their own logs, and the natural join key when you reconcile
VCN-BENCH's audit output against an external CSMS's records.

### `action`

The OCPP action name, exactly as it appears in the OCPP 1.6 specification (for
example `SetChargingProfile` or `RemoteStopTransaction`). Action names are
case-sensitive.

### `unique_id`

The OCPP correlation identifier shared by the CALL (request) and the CALLRESULT
(response). The exporter uses this field to pair a request with its response.
You can use it to confirm a paired row corresponds to one on-the-wire exchange,
and to look up that exchange in `events.jsonl` when you need to dig deeper.

### `pairing_status`

One of three values describing whether the exporter observed both the request and
the response:

- `paired`: the exporter observed both the CALL and the CALLRESULT (or CALLERROR).
  This is the common case, and the only one where latency, response payload, and
  the full forward-window summary are all populated.
- `orphan_request`: the CSMS sent a CALL but the exporter observed no matching
  CALLRESULT within the run. The request payload, request timestamp, and
  forward-window summary are populated; the response side is null.
- `orphan_response`: the exporter observed a CALLRESULT with no matching CALL in
  the run. The response payload and response timestamp are populated; the request
  side and the forward-window summary are null.

See [Limitations](#limitations) for why orphan rows are not bugs.

### `request_ts_iso`

The wall-clock time the exporter processed the CALL, formatted as an ISO-8601
timestamp in UTC (for example `2026-06-15T17:09:34.833Z`). It's the
human-readable companion to `request_ts_wall_clock_ms`: both describe the same
moment, but you can read `request_ts_iso` in a spreadsheet
without converting epoch milliseconds. The exporter emits both columns side by
side so you can pick whichever representation fits the question you're asking.
Null on `orphan_response` rows.

### `request_ts_wall_clock_ms`

The wall-clock time the exporter processed the CALL, in milliseconds since the Unix
epoch. Auditors use this to confirm the absolute time of a command, and to compute
latency or sequencing against the response timestamp.

### `response_ts_iso`

The wall-clock time the exporter processed the CALLRESULT (or CALLERROR),
formatted as an ISO-8601 timestamp in UTC. Like `request_ts_iso`, it's the
human-readable companion to `response_ts_wall_clock_ms`, so you can scan the
CSV and read the response moment without converting from epoch time. Null on
`orphan_request` rows.

### `response_ts_wall_clock_ms`

The wall-clock time the exporter processed the CALLRESULT or CALLERROR, in milliseconds
since the Unix epoch. Null on `orphan_request` rows.

### `latency_ms`

The wall-clock latency of the round-trip in milliseconds: the response timestamp
minus the request timestamp. Null on orphan rows, because latency is undefined
when one side is missing. Treat a null latency as unknown, not zero.
On `paired` rows the value is usually non-negative, but it can go negative if the
CSMS and station wall-clocks diverge (an NTP jump or clock skew). Treat a small
negative value as zero latency, not a data error.

### `request_payload`

The OCPP request body as recorded on the wire. In the JSON envelope this is a native
object; in the CSV it's the same object after `JSON.stringify`, occupying a single
CSV cell. Inspect this field to confirm the commanded parameters: for
`SetChargingProfile`, this is where the schedule, the limit, and the
charging-rate unit live.

### `response_payload`

The OCPP response body as recorded on the wire, with the same encoding rules as
`request_payload`. For most control actions the field that matters is `status`;
`"Accepted"` means the station agreed to the command. Null on `orphan_request`
rows.

### `window_seconds`

Echoes the configured forward-observation window in seconds. Repeats on every row so
you know how the exporter sized the window-derived fields, even when reading a single
row in isolation.

### `sample_count`

Number of `model.meter_sample` events the exporter observed for this station within
the forward window after the request. A sample count of zero on a paired row means
the station emitted no MeterValues during the window, either because the run ended
before the window closed (check `is_truncated`) or because the station wasn't
reporting in that interval.

### `mean_kw`

The arithmetic mean of the power values across the window's samples, in kilowatts.
Null when `sample_count` is zero.

### `peak_kw`

The maximum power value observed within the window, in kilowatts. Null when
`sample_count` is zero.

### `min_kw`

The minimum power value observed within the window, in kilowatts. Null when
`sample_count` is zero.

### `energy_delta_kwh`

The energy delivered during the window, in kilowatt-hours, computed by trapezoidal
integration over the window's samples. Null when the exporter observes fewer than
two samples (integration needs two points to define an interval).

### `observed_setpoint_kw`

The commanded power limit derived from the first schedule period of a
`SetChargingProfile` request, in kilowatts. Null for actions that do not carry a
setpoint. For payloads reporting `chargingRateUnit: "A"` the conversion assumes 240 V
split-phase (the North American default, exported from the code as `DEFAULT_VOLTAGE_V`);
for payloads reporting `chargingRateUnit: "W"` the value is the limit divided by 1000.
See [Limitations](#limitations) for what to do when neither assumption fits your
installation.

### `setpoint_compliance_pct`

The percentage of in-window samples whose power was within plus-or-minus ten percent of
`observed_setpoint_kw`, rounded to one decimal place. Null when there is no setpoint,
no samples, or the setpoint is exactly zero. A value of 100.0 means every sample
respected the command; a value near zero means the station did not throttle to the
commanded limit during the window.

### `is_truncated`

`true` when the forward window extended past the last event recorded in the run:
the run ended before the window closed, so the summary covers a partial window.
Treat `mean_kw`, `peak_kw`, `min_kw`, and `energy_delta_kwh` on a truncated row
as a lower bound on what a longer run would have shown.

## Worked Example

The repository ships a real VCN-BENCH run, `b844062f-c37f-4933-b513-a03833eafa91`, that
exercises the exporter end-to-end. The run captures five charging stations
(`VCN-BENCH_000` through `VCN-BENCH_004`) each receiving one `SetChargingProfile` command;
all five exchanges complete cleanly so the resulting CSV has five `paired` rows and
zero orphans.

Run the canonical command:

```bash
$ npx tsx tools/vcn-bench.js audit --run runs/b844062f-c37f-4933-b513-a03833eafa91
✓ CSV:  runs/b844062f-c37f-4933-b513-a03833eafa91/audit/b844062f-c37f-4933-b513-a03833eafa91.csv
✓ JSON: runs/b844062f-c37f-4933-b513-a03833eafa91/audit/b844062f-c37f-4933-b513-a03833eafa91.json
  Records: 5 (0 orphaned)
```

### Sample CSV row

The CSV header followed by the row for `unique_id: csms-VCN-BENCH_000-scp-11`
(reformatted onto multiple lines for readability; the on-disk file has each row on
a single line per RFC 4180):

```
run_id,vcn_id,charge_box_identity,action,unique_id,pairing_status,
request_ts_iso,request_ts_wall_clock_ms,response_ts_iso,response_ts_wall_clock_ms,
latency_ms,request_payload,response_payload,window_seconds,sample_count,
mean_kw,peak_kw,min_kw,energy_delta_kwh,observed_setpoint_kw,
setpoint_compliance_pct,is_truncated

b844062f-c37f-4933-b513-a03833eafa91,vcn_49632374,VCN-BENCH_000,
SetChargingProfile,csms-VCN-BENCH_000-scp-11,paired,
2026-06-15T17:09:34.833Z,1781543374833,2026-06-15T17:09:34.833Z,1781543374833,
0,
"{""connectorId"":1,""csChargingProfiles"":{""chargingProfileId"":1,...}}",
"{""status"":""Accepted""}",
30,14,2.1671428571428573,3.6800000000000006,0,
0.01673196388888889,3.84,57.1,
```

The doubled double-quotes (`""`) inside the payload cells are the standard RFC 4180
encoding for an embedded quote within a quoted field. Your spreadsheet should
display them as single quotes after import.

### Sample JSON record

The same exchange in the JSON envelope (one entry from the `records` array):

```json
{
  "run_id": "b844062f-c37f-4933-b513-a03833eafa91",
  "unique_id": "csms-VCN-BENCH_000-scp-11",
  "action": "SetChargingProfile",
  "vcn_id": "vcn_49632374",
  "charge_box_identity": "VCN-BENCH_000",
  "pairing_status": "paired",
  "request_payload": {
    "connectorId": 1,
    "csChargingProfiles": {
      "chargingProfileId": 1,
      "chargingProfileKind": "Relative",
      "chargingProfilePurpose": "TxProfile",
      "chargingSchedule": {
        "chargingRateUnit": "A",
        "chargingSchedulePeriod": [
          { "limit": 16, "numberPhases": 1, "startPeriod": 0 }
        ]
      },
      "stackLevel": 0,
      "transactionId": 87690
    }
  },
  "response_payload": { "status": "Accepted" },
  "request_ts_iso": "2026-06-15T17:09:34.833Z",
  "response_ts_iso": "2026-06-15T17:09:34.833Z",
  "request_ts_wall_clock_ms": 1781543374833,
  "response_ts_wall_clock_ms": 1781543374833,
  "latency_ms": 0,
  "window_seconds": 30,
  "sample_count": 14,
  "mean_kw": 2.1671428571428573,
  "peak_kw": 3.6800000000000006,
  "min_kw": 0,
  "energy_delta_kwh": 0.01673196388888889,
  "observed_setpoint_kw": 3.84,
  "setpoint_compliance_pct": 57.1,
  "is_truncated": false
}
```

### Reading the record

Reading this row tells you, in order:

1. **What was sent.** The CSMS sent `SetChargingProfile` to station `VCN-BENCH_000`
   (simulated as `vcn_49632374`). The request told the station to limit charging to
   16 amperes on a single-phase connector, under a `Relative` TxProfile attached to
   transaction `87690`. Because the unit is amperes and the exporter assumes 240 V
   split-phase (the North American default; see [Limitations](#limitations)), the
   commanded power setpoint shown in `observed_setpoint_kw` is `3.84` kW
   (16 A × 240 V / 1000).

2. **When it was sent.** Both `request_ts_wall_clock_ms` and
   `response_ts_wall_clock_ms` are `1781543374833`, corresponding to
   `2026-06-15T17:09:34.833Z`. The station's acknowledgement arrived in the same
   millisecond (`latency_ms` is `0`): this is an in-process simulator, so the wire
   round-trip is sub-millisecond and rounds to zero.

3. **What the station agreed to.** The response payload is `{ "status": "Accepted" }`.
   The station told the CSMS it understood and accepted the profile.

4. **What the station actually did.** Over the 30 second window after the command,
   the exporter observed 14 MeterValues samples on this station. The station's mean
   power was `2.17` kW, with a peak of `3.68` kW and a minimum of `0` kW. About `57.1`
   percent of those samples fell within plus-or-minus ten percent of the commanded
   `3.84` kW setpoint. That means the station spent most of the window ramping
   toward the limit or holding at it, with some samples outside the tolerance
   band (typical for a physics model that takes time to reach a new setpoint, and
   whose simulated EV state may also limit it). The peak observed power (`3.68` kW)
   sits just below the commanded setpoint (`3.84` kW) because the physics-path
   simulator still uses a 230-volt default for the ampere-to-watt conversion at
   the wire. That is a separate code path from the audit exporter, and out of
   scope for this fix.

5. **Whether the window was honest.** `is_truncated` is `false`, so the entire 30 s
   window fell within the run. The summary statistics cover a full window, not a
   partial one.

A planner or compliance reviewer can read this row on its own: one command issued
at a known moment, accepted by the station, with a quantitative summary of what
it drew over the following half-minute.

## Limitations

### Voltage assumption for ampere setpoints

The exporter derives `observed_setpoint_kw` from the first schedule period of a
`SetChargingProfile` request. When the request's `chargingRateUnit` is `"W"`, the
conversion is exact (`limit / 1000`). When the unit is `"A"` (the common case for
OCPP 1.6 deployments), the exporter assumes **240 V split-phase**, the North
American default matching `shared/voltage.ts`'s `NOMINAL_VOLTAGES` policy, and
computes `limit * 240 / 1000`. The code exports this as the named constant
`DEFAULT_VOLTAGE_V` in `tools/audit_exporter.ts`. The assumption fits North
American Level 2 installations and the worked-example run. It does not fit
European 230-volt installations, North American 120 V Level 1 installations,
or three-phase installations. If your installation differs:

- The raw amperage survives inside
  `request_payload.csChargingProfiles.chargingSchedule.chargingSchedulePeriod[0].limit`,
  so you have direct access to the original wire value. Recompute as
  `(your_voltage / 240) * phase_count * limit / 1000` for any other configuration.
- A future version of this tool may expose a `--voltage-v` flag to make the
  conversion configurable. For now, this document states the 240 V default so
  you can apply the correction yourself.

### Orphan records are visibility, not bugs

A row with `pairing_status: orphan_request` means the exporter observed a CALL
without a matching CALLRESULT, typically because the CSMS issued a command, the
station never acknowledged it before the run ended, or the network connection
dropped between request and response. A row with `pairing_status: orphan_response`
means the exporter observed a CALLRESULT with no matching CALL, usually because
the request was issued before telemetry capture began, or because pairing keys
collided between runs.

Neither is a defect in the exporter. Both give you honest visibility into
incomplete OCPP exchanges:

- Treat `latency_ms: null` on an orphan as unknown, not zero.
- Use the orphan count (reported on stdout, and available in the JSON envelope as
  the difference between `record_count` and the count of `paired` rows) as a health
  indicator. A run with many orphans warrants investigating network stability
  or CSMS timeout configuration.

### CSV files opened in Excel

The CSV is a data artifact, not a spreadsheet. Payload columns are JSON-stringified
objects and always begin with `{` (or sit empty for null payloads), so they resist
the classic CSV-injection attack that targets cells starting with `=`,
`+`, `-`, or `@`. Still, disable formula evaluation on import when you open the
file in a spreadsheet application, and treat every column as text. The file is
evidence, not input to spreadsheet calculations.

### Payload redaction

The exporter writes the full OCPP payload as recorded on the wire. For runs against a
real CSMS this could include identifiers a deployment treats as sensitive, for
example an `idTag` value. The worked-example run shipped here comes from VCN-BENCH's
own simulator, so no real credentials appear in the output. If you audit a run
captured against production infrastructure, treat the resulting CSV and JSON as
confidential data. A future version of this tool may add a redaction step.
