# Scenario Definition

A scenario is a YAML file describing a fleet of VCNs, what happens to them over
time, and which CSMS to talk to. It is the input to both `vcn-bench run` and the web
UI's run button.

> **Rewritten 2026-09-22 (v1.6).** The previous version of this document described
> a schema that predated `generators:`, `adapter:` and `model:`, and listed only
> four legacy actions. Re-check anything you remember from it against what's here.

## Two things that will fail your run

**1. `model.nominal_voltage_v` is required on the server path.** `server/bridge.ts`
throws before the run starts if it is absent or outside the accepted set
(`120, 208, 240, 277, 480`, defined in `shared/voltage.ts`). The check is
unconditional: a stub-adapter scenario is not exempt. The CLI validator does *not* check this, so a
scenario can pass `vcn-bench validate-scenario` and still fail in the web UI.

**2. `program.enroll` is what triggers `BootNotification`.** A scenario that opens a
session without enrolling first never boots onto the CSMS.
`interoperability.protocol_conformance_pct` then scores 0, because `BootNotification`
is one of its three required sent actions. Enroll before you open a session.

## Top-level schema

```yaml
name: string            # required
version: string         # recommended; a warning if missing
description: string     # optional, free text

# Exactly one of vcn_cohort or fleet.cohorts is required.
vcn_cohort:
  count: number         # >= 1
  config: object        # optional per-VCN config passed to every VCN

fleet:
  cohorts:
    - name: string      # required
      count: number     # required, positive integer

# Which CSMS to talk to. OMITTING THIS IS MEANINGFUL: with no adapter block the
# run uses the stub adapter, which simulates OCPP traffic without a network and
# never contacts a CSMS.
adapter:
  type: ocpp16j | stub
  options: {...}        # see below

model:
  nominal_voltage_v: number          # REQUIRED on the server path (see above)
  physics_sample_interval_ms: number # optional, floored at 50

# At least one of timeline or generators is required.
timeline: [...]         # explicit events; see Actions
generators: [...]       # programmatic event expansion; see Generators

site_limit_schedule:    # optional; pushed to the Opti-VGI sidecar
  - offset_s: number    # >= 0
    kw: number          # >= 0; 0 is valid and means full curtailment

assertions:             # optional
  timing_fidelity:
    p95_threshold_ms: number
    max_threshold_ms: number

builder_mode: fleet | csms-injection   # written by the scenario builder
seed: number            # optional; makes a run reproducible
```

### Keys the validator does not check

`scenario/validator.js` validates `name`, the cohort, the timeline and the
generators. It does **not** reject unknown top-level keys, and it never reads
`description`, `model`, `adapter`, `time`, `site_limit_schedule`,
`response_config`, `builder_mode`, `concurrency`, `tags` or `seed`. The validator
ignores a typo in any of those instead of flagging it.

### `time:` is ignored

F146 removed accelerated time mode on 2026-09-10. The loader reads a `time.mode`
or `time.speed` in an older scenario and discards it instead of rejecting it, so
old files still load. Every run is real time: a 12-hour scenario takes 12 hours.

## Adapter options

All keys live under `adapter.options`. Every key accepts either `snake_case` or
`camelCase`. The adapter passes the block through unfiltered, so an
unrecognised key produces no error or warning.

| Option | Default | Purpose |
|--------|---------|---------|
| `csms_url` | — | WebSocket endpoint. The charge box identity is appended as the path. |
| `cbid_prefix` | — | Identity becomes `PREFIX_000`, `PREFIX_001`, … from the VCN index |
| `charge_box_identity` | — | One exact identity for the **whole cohort**; only sane at `count: 1` |
| `voltage_v` | `240` | Nominal voltage for A↔kW conversion |
| `phases` | `1` | Phase count |
| `connector_id` | `1` | OCPP connector |
| `id_tag` | `VCN-BENCH_TAG_001` | Shared authorization tag |
| `per_vcn_id_tag` | `false` | Use each VCN's own id as its idTag. Required for CitrineOS, which mishandles `concurrentTransaction` on a shared tag |
| `meter_values_interval_s` | — | MeterValues reporting period |
| `meter_start_wh` / `meter_value_wh_increment` | — | Meter register seeding |
| `call_timeout_ms` | `30000` | OCPP CALL timeout |
| `connect_timeout_ms` | `10000` | WebSocket connect timeout |
| `heartbeat_interval_s` | from BootNotification | Heartbeat period |
| `retry_max_attempts` / `retry_backoff_ms` / `retryable_actions` | — | Retry policy |
| `skip_scp_wait` | `false` | Skip the 5 s SetChargingProfile wait after StartTransaction, for a CSMS that does not send one automatically |
| `apply_smart_charging` / `smart_charging_connector_id` | — | Smart-charging handling |
| `charge_point_vendor` / `charge_point_model` / `firmware_version` | `VCN-BENCH` / `VCN-Sim` / `1.0.0` | BootNotification identity fields |
| `concurrency` | `1` | Simultaneous BootNotification handshakes |
| `reason_on_stop` | — | StopTransaction reason |

**Charge box identity resolution**, highest precedence first:
`charge_box_identity` → `cbid_prefix_%03d` → the VCN's own generated id
(`vcn_<sha8>`). With `cbid_prefix` **and** `per_vcn_id_tag: true`, a single node
presents two different strings: `VCN-BENCH_007` as its identity and
`vcn_a3f2c1d9` as its idTag.

**`concurrency` only helps when enrollment is not staggered.** A staggered window
dispatches VCNs sequentially, so the semaphore never sees more than one handshake
in flight. Set `enroll_window_ms: 0` to fire them all at once and let concurrency
be the throttle.

## Timeline actions

```yaml
timeline:
  - offset_ms: number     # required; milliseconds from run start
    action: string        # required
    target: string        # "all" (default), "vcn_0", or "cohort:<name>"
    params: object        # action-specific
    description: string   # optional
```

| Action | Params | Description |
|--------|--------|-------------|
| `program.enroll` | — | Boot onto the CSMS. **Triggers BootNotification** |
| `program.unenroll` | — | Leave the CSMS |
| `control.session.start` | `duration_ms` (fleet mode) | Open a charging transaction |
| `control.session.stop` | — | Close the transaction |
| `control.setpoint` | `setpoint_kw` | Request a power setpoint |
| `control.envelope` | `envelope_kw`, `duration_ms` | Apply a power envelope for a window |
| `device.offline` / `device.online` | — | Simulate loss and recovery of connectivity |

`scenario/actions.js` accepts `connect`, `start_charging`, `stop_charging` and
`disconnect` as legacy aliases and normalizes them. Prefer the canonical names
above in new scenarios.

## Generators

`generators:` expands into timeline events at load time. Use it instead of writing
a thousand timeline entries by hand.

| Type | Required | Optional |
|------|----------|----------|
| `program_enroll_all` | `at_ms` | `target`, `description` |
| `program_unenroll_all` | `at_ms` | `target`, `description` |
| `staggered_enroll_all` | `enroll_offsets_ms` **or** `enroll_window_ms` | `target`, `description_prefix` |
| `staggered_enroll_then_session` | one enroll field, `session_duration_ms` | `session_id_prefix`, `ev_model`, `ev_model_overrides`, `evse_type`, `initial_soc`, `target_soc` |
| `staggered_control_sessions` | one start field, one stop field | `session_id_prefix`, `target` |
| `setpoint_sequence` | `setpoints: [{at_ms, setpoint_kw}]` | `target`, `description_prefix` |
| `ev_charge_profile` | — | `ev_model` (`random`), `ev_model_overrides`, `evse_type` (`L2-240-32`), `initial_soc` (`0.2`), `target_soc` (`0.95`), `sample_interval_ms` (`60000`), `base_offset_ms` (`0`), `session_duration_ms` (defaults to 12 h) |

A `*_window_ms` field takes either a scalar or a `[min, max]` pair and spreads
VCNs across it. A `*_offsets_ms` field takes an explicit list, one per VCN.

**`0` is a legal window.** The guards accept it; only `undefined`, `null` and an
empty array count as absent. (Before v1.6 the guards used truthiness checks, so
they wrongly rejected `enroll_window_ms: 0`.)

### Per-VCN EV model overrides

`ev_model_overrides` is a sparse map keyed by the ordinal target string, so only
the VCNs you change appear:

```yaml
generators:
  - type: staggered_enroll_then_session
    ev_model: Chevy_Bolt_2017
    ev_model_overrides:
      vcn_1: Volkswagen_ID4_2023
```

A non-string or empty-string entry falls back to `ev_model` without an error.
Only `staggered_enroll_then_session` and `ev_charge_profile` read this key.

## Targets

- `all` — every VCN (the default)
- `vcn_0`, `vcn_1`, … — one VCN by **ordinal index**
- `cohort:<name>` — every VCN in a named `fleet.cohorts` entry

> The ordinal `vcn_0` in a scenario is **not** the VCN's runtime id, which is a
> hash like `vcn_a3f2c1d9`. They look alike and are unrelated; targets resolve
> positionally.

## Example

A complete, runnable scenario against the bundled mock CSMS
(`npm run mock:csms`):

```yaml
name: example_session
version: "1.0.0"
description: One VCN, one setpoint, against the in-repo mock CSMS.

adapter:
  type: "ocpp16j"
  options:
    cbid_prefix: "VCN-BENCH"
    csms_url: "ws://localhost:9000"
    meter_values_interval_s: 2
    voltage_v: 240
    phases: 1

vcn_cohort:
  count: 1

model:
  nominal_voltage_v: 240

timeline:
  - offset_ms: 0
    action: program.enroll
    target: all

  - offset_ms: 5000
    action: control.session.start
    target: all

  - offset_ms: 10000
    action: control.setpoint
    target: all
    params:
      setpoint_kw: 3.84

  - offset_ms: 120000
    action: control.session.stop
    target: all

  - offset_ms: 125000
    action: program.unenroll
    target: all

assertions:
  timing_fidelity:
    p95_threshold_ms: 5000
    max_threshold_ms: 15000
```

The mock CSMS dispatches a 16 A TxProfile, 3.84 kW at 240 V. The example
setpoint matches that value. Ask for a different number and the scorecard
reports the shortfall.

## Validating

```bash
npx tsx tools/vcn-bench.js validate-scenario --scenario scenario/examples/basic_session.yaml
```

The command is `validate-scenario`, not `validate`. It does **not** check
`model.nominal_voltage_v`; only the server path does.

## Where scenarios live

- `scenario/examples/` — standalone YAML for the CLI. Protocol and regression
  fixtures.
- `scenarios/v1.3-demo/` — the 6/50/200/500/1000-VCN scale-demo scenarios.
- `server/seed-templates.ts` — the six templates the **web UI** shows. These are
  seeded into the database at boot and are not files on disk. See the README.
