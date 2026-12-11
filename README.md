# VCN Bench: Real-Time Flexible Load Validation Platform

VCN Bench tests whether your charging station management system controls EV chargers correctly at fleet scale. It simulates thousands of EV chargers communicating with your CSMS over Open Charge Point Protocol (OCPP), the industry standard, then scores whether the CSMS dispatched them correctly.

Utilities, charge point operators, and aggregators use it to get concrete evidence that their EV charging control works under load. If you dispatch a fleet of flexible loads and need proof the control system works as intended, this tool applies to you too.

A **VCN (Virtual Control Node)** is a digital twin of one controllable endpoint: its protocol behaviour, its physical load response, and its fault modes. In this release, one VCN pairs an EVSE (the charging station) with the EV plugged into it, and simulates both together. The runtime, the scenario language, the telemetry contract, and the six scoring categories are load-neutral. They describe setpoints, envelopes, dispatch, and curtailment, never charging specifics. The **adapter** (`adapters/ocpp16j/`) and the EV physics models make this release EV-specific, and both sit behind a seam a different load type can plug into.

## What It Does

- Simulates fleets of controllable loads against a real or mock control system (in this release, EV chargers against a CSMS over OCPP 1.6J WebSocket)
- Executes deterministic scenarios defined in YAML (session lifecycle, smart charging profiles, envelope tracking)
- Models realistic EV physics with a 6-stage pipeline: dead band, per-setpoint offset, direction-dependent latency, asymmetric ramp, noise injection, and a quantization snap applied only to the reported value
- Ships 25 validated EV models (2013-2025, 20 BEVs + 5 PHEVs) fitted against real ChargeX PWM Test data (mean RMSE = 1.41A)
- Scores runs with automated assertions and a TypeScript scoring engine across six categories (reliability, responsiveness, fleet performance, energy, interoperability, platform health)
- Produces JSONL telemetry, audit packs, and run manifests for post-analysis

## Demo

A 30-VCN "Demand Response Event" scenario running end-to-end against the bundled mock CSMS: enrollment, a live power cap taking effect and releasing, and a walkthrough of the resulting scorecard.

![VCN Bench demo: a 30-VCN Demand Response Event scenario running end-to-end](docs/images/demo.gif)

[Full-quality video (MP4, with scrubbing/pause)](docs/images/demo.mp4)

The Quick Start below gets you to the same dashboard in a couple of minutes.

## Quick Start

### Prerequisites

- Node.js 22+
- Python 3.11+, optional and only needed for the EV-model validation tools in `tools/` (`numpy`, `pandas`, `matplotlib`). Not needed to run or score scenarios.
- PostgreSQL (for the web dashboard, optional for CLI-only use)

### Install

```bash
npm install
```

Only if you intend to use the Python EV-model tools in `tools/`:

```bash
uv sync
```

That installs numpy, pandas and matplotlib, plus the `dev` group (flask +
pytest) which uv includes by default. Then prefix the Python commands below
with `uv run`, or activate `.venv`.

### Run a Scenario (Web App)

Start the dashboard:
```bash
npm run dev
```

In a second terminal, start the built-in mock CSMS so Quick Start has
something to talk to:
```bash
npm run mock:csms
```

Open `http://localhost:5000` and sign in. The Live Dashboard lists
ready-to-run scenarios:

![Live Dashboard with a list of scenarios to start](docs/images/live-dashboard-start-scenario.png)

Click **Run** on **Quick Start (Mock CSMS)**. The dashboard switches to a
live view: real-time power, the protocol log, and a pass/fail scorecard once
the run finishes.

![A run in progress on the Live Dashboard](docs/images/live-run-in-progress.png)

Open any scenario from the **Scenarios** tab to edit it in the scenario
builder: fleet composition, charging sessions, setpoints, and the CSMS
connection all live here.

![Editing a scenario in the scenario builder](docs/images/scenario-builder.png)

### Run a Scenario (CLI)

The web app is the recommended way to run and edit scenarios. The CLI exists
for automation, CI, and scale testing (see [CLI Reference](#cli-reference)
below). Reach for it when scripting a run instead of clicking through the UI:

```bash
npx tsx tools/vcn-bench.js run \
  --scenario scenario/examples/basic_session_with_adapter_ocpp16j_online.yaml \
  --out runs/my_test \
  --csms ws://<host>:8092
```

`--csms` overrides the scenario's `adapter.options.csms_url`; the run records
the endpoint it actually used in `resolved_scenario.json`. The stub adapter
(`basic_session_with_adapter_stub.yaml`) needs no CSMS at all. Score a
finished run or validate a scenario file without running it:

```bash
npx tsx tools/vcn-bench.js score --run runs/my_test
npx tsx tools/vcn-bench.js validate-scenario --scenario scenario/examples/basic_session.yaml
```

## CLI Reference

```bash
npm run cli -- <command>
# or
npx tsx tools/vcn-bench.js <command>
```

| Command | Description |
|---------|-------------|
| `validate-scenario --scenario <path>` | Validate a scenario YAML file |
| `run --scenario <path> --out <dir>` | Execute a scenario and produce run artifacts |
| `score --run <dir>` | Run TypeScript metrics scoring on a completed run |
| `scale-test --csms <url> --vcns <n> --duration <s>` | Drive a large VCN fleet against a CSMS |
| `audit --run <dir>` | Build an audit pack (artifacts + checksums + index) |

## NPM Scripts

| Script | Description |
|--------|-------------|
| `npm test` | Run test suite (Vitest) |
| `npm run check` | TypeScript type-check (both configs, see below) |
| `npm run lint` | ESLint (`npm run lint:fix` to autofix) |
| `npm run dev` | Start dev server (Express + Vite) |
| `npm run build` | Build the production bundle |
| `npm run start` | Run the production build (`node dist/index.js`) |
| `npm run cli -- <cmd>` | Run CLI commands |
| `npm run mock:csms` | Start mock CSMS on port 9000 |
| `npm run test:watch` | Run tests in watch mode |
| `npm run test:coverage` | Run tests with coverage |

## Scenarios

Two separate sets exist, and neither substitutes for the other.

### Built-in templates (the web UI)

The server seeds six templates into the database at boot, and the scenario
picker shows them. They live in `server/seed-templates.ts`, not on disk.
Seeding requires `ADMIN_USER`; without it, the picker stays empty and the boot
log reports why.

| Template | VCNs | CSMS | Runtime | Purpose |
|----------|------|------|---------|---------|
| Quick Start (Mock CSMS) | 1 | built-in mock | ~2 min | **Start here.** Works with no external CSMS |
| Ramp & Physics Response | 1 | `SEED_CSMS_URL` | ~2 min | EV ramp rate, latency, dead band |
| Multi-Period Smart Charging | 1 | `SEED_CSMS_URL` | ~3 min | Multi-period `SetChargingProfile` honoured end to end |
| Demand Response Event | 30 | `SEED_CSMS_URL` | ~10 min | Fleet enroll → DR envelope → release |
| Scale Test — 100 VCN | 100 | `SEED_CSMS_URL` | ~5 min | Enrollment throughput |
| Aggressive Curtailment — 1000 VCN | 1000 | `SEED_CSMS_URL` | ~22 min | Scale demo; needs CitrineOS + Opti-VGI |

Quick Start is the only template calibrated to a specific CSMS: it expects
3.84 kW, the 16 A TxProfile the bundled mock dispatches at 240 V, so a healthy
install scores green. Run `npm run mock:csms` first.

Every other template states realistic intent. If the CSMS under test
under-delivers, the scorecard reports a FAIL. That FAIL describes your CSMS's
real behaviour, not a broken template.

Set `SEED_CSMS_URL` to your own stack before using the other five; the default is
a deliberately non-routable `.invalid` placeholder.

### On-disk example scenarios (the CLI)

`scenario/examples/` holds standalone YAML for `vcn-bench run --scenario <path>`.
These are protocol and regression fixtures, not curated templates, and the web UI
never reads them.

| Example | Purpose |
|---------|---------|
| `basic_session.yaml` | Simple session baseline |
| `basic_envelope.yaml` | Envelope tracking |
| `basic_setpoint.yaml` | Setpoint following |
| `basic_session_with_adapter_stub.yaml` | Stub adapter, no network required |
| `smart_charging_multi_period.yaml` | Multi-period smart charging schedule |
| `metervalues_timing_test.yaml` | MeterValues timing fidelity |
| `energy_accumulation_test.yaml` | Session energy accounting |
| `ev_response_dynamics_test.yaml` | EV physics response |
| `fleet_availability_lifecycle_test.yaml` | Fleet availability transitions |
| `local_optivgi_smoke.yaml` | Local Opti-VGI stack smoke test |
| `prod_csms_*.yaml` | Soak tests against your own CSMS; fill in the `REPLACE_WITH_…` placeholders first |
| `basic_session_with_adapter_ocpp16j_online*.yaml` | OCPP protocol tests (conformance, retry, remote start, meter, full) |
| `basic_session_with_adapter_ocpp16j_offline.yaml` | OCPP adapter with no `csms_url` set (offline mode) |

`scenarios/v1.3-demo/` holds the 6/50/200/500/1000-VCN scale-demo scenarios used
to produce the published scale evidence, plus a few supporting files: a
20-VCN smoke test, a faster-enrollment 1000-VCN variant, and the Opti-VGI
VCN-config fixture used by its own test.

## Architecture

```
adapters/           Protocol adapters (OCPP 1.6J + stub)
  ocpp16j/          4 composable modules + thin orchestrator
    session_manager.ts    Session lifecycle, SCP waiters
    profile_manager.ts    Charging profile storage, envelope computation
    ocpp_messaging.ts     WebSocket, CALL framing, heartbeat
    physics_integration.ts MeterValues loop, physics simulators
    ev_physics_simulator.ts 6-stage EV physics pipeline
    index.ts              Thin orchestrator wiring modules
  stub/             Stub adapter for offline testing
core/               Shared utilities, contracts, assertion engine
scenario/           Scenario loader, validator, action vocabulary
  examples/         Standalone YAML scenarios for the CLI (see Scenarios below)
vcn_runtime/        VCN state machine, scheduler, clock, 25 EV models
telemetry/          JSONL telemetry writer and event types
metrics/            TypeScript scoring engine (6 metric categories)
tools/              CLI entry point, mock CSMS, EV-model validation, audit export
  internal/         EC2 + CitrineOS lab scripts; not needed to use the tool
audit/              Audit pack builder
server/             Express backend with REST API, auth, simulation bridge, and WebSocket broadcasting
  auth.ts             JWT + session auth, Passport local strategy, rate limiting
  routes.ts           REST endpoints, apiError envelope, scenario/run CRUD
  storage.ts          IStorage interface with MemStorage and DrizzleStorage
  bridge.ts           Simulation bridge wrapping CLI pipeline for HTTP use
  broadcaster.ts      Socket.IO /dashboard namespace, JWT auth, 2s fleet snapshots, OCPP streaming
client/             React 18 SPA: live dashboard, run detail + scorecard, scenario builder
```

### OCPP 1.6J Adapter

The adapter handles the full OCPP 1.6J message set: BootNotification, StatusNotification, Authorize, StartTransaction, StopTransaction, MeterValues, SetChargingProfile, ClearChargingProfile, GetCompositeSchedule, RemoteStartTransaction, RemoteStopTransaction, TriggerMessage, Heartbeat, and GetConfiguration.

Each module owns its state exclusively and exposes a `cleanup(vcnId)` method that runs on WebSocket close. No Map leaks persist across sessions.

### EV Physics Simulator

25 validated EV models with a 6-stage pipeline per VCN:

1. **Dead band**: ignores setpoint changes below threshold
2. **Per-setpoint offset**: piecewise-linear offset table
3. **Direction-dependent latency**: configurable response delay
4. **Asymmetric ramp**: different up/down ramp rates
5. **Noise injection**: deterministic pseudo-random noise
6. **Quantization snap**: discrete current steps, applied only to the reported value, never to the internal power accumulator

```bash
# Fit model parameters against real charging data
# (rewrites vcn_runtime/ev_models_data.json and tools/plots/*.png)
uv run tools/validate_ev_models.py --verbose --plot

# E2E validate all 25 models (Python reference vs JS runtime)
uv run tools/ev_model_validation_e2e.py --all --plot --verbose
```

Full documentation: [`docs/ev_models.md`](docs/ev_models.md) and [`docs/ev_model_validation_report.md`](docs/ev_model_validation_report.md)

## Testing

3,700+ tests across 200+ files covering adapter modules, physics simulator, OCPP protocol
sequences, scoring metrics, auth, storage CRUD, REST API endpoints, WebSocket broadcaster
integration, and the React client:

```bash
npm test
```

Test files are co-located next to source (`*.test.ts` beside `*.ts`). The test suite uses in-process mock CSMS instances (WebSocketServer) for protocol integration tests.

## CI/CD

GitHub Actions (`.github/workflows/ci.yml`) runs on every push. Each job
declares its own container image:

| job | image | does | blocks merge |
|---|---|---|---|
| `test` | `node:22-bookworm-slim` | `npm ci` → `npm run lint` → `npm test` → `npm run check` | yes |
| `python-test` | `python:3.12-slim` | `uv sync --locked` → `pytest tools/optivgi-sidecar/test_app.py tools/internal/test_optivgi_app_override.py` | yes |
| `build` | `node:22-bookworm-slim` | `npm run build`, then boots `dist/index.js` and smoke-tests it | yes |
| `audit` | `node:22-bookworm-slim` | `npm audit --audit-level=high` | no (informational) |

### Static analysis

Two type-check passes, both run by `npm run check`:

| Config | Covers |
|--------|--------|
| `tsconfig.json` | `client/src`, `shared`, `server`: the editor/build view; excludes tests |
| `tsconfig.check.json` | Everything, tests included |

The second exists because the first left 13 tracked non-test files and all 88 test
files unchecked. ESLint (`eslint.config.js`) is scoped to correctness and dead code,
not formatting. This repo has no formatter, so layout rules would only produce
noise. Warnings are advisory; errors block CI.

## CSMS Under Test

Scenarios run against any OCPP 1.6J CSMS. This platform supports three targets:

| Target | Use |
|--------|-----|
| Stub adapter | No CSMS at all, fastest for logic and physics checks |
| Mock CSMS (`npm run mock:csms`) | In-process OCPP 1.6J server; offline testing and CI |
| CitrineOS + Opti-VGI on EC2 | The real thing: dynamic site limits, scale evidence |

The CitrineOS stack runs on EC2, never locally. `tools/internal/ec2-deploy.sh` brings it up,
`tools/internal/ec2-preflight.sh` gates each run, `tools/internal/ec2-teardown.sh` snapshots and destroys it.
Dynamic site limits flow through the Opti-VGI sidecar (`tools/optivgi-sidecar/`). If that push
fails, the run proceeds uncapped, so a completed bridge run records the outcome in
`run_manifest.json` as `site_limit_injection.status`. Only `"applied"` licenses a compliance
claim against the requested cap. See `docs/contracts/run_manifest.md` and `docs/optivgi-sidecar.md`
for the operational detail.

## Roadmap

This is the v1.0 public release. It includes the React dashboard and
the scale hardening described above, verified against 1000-VCN runs.

**Scale achieved:** 1000 concurrent VCNs against a mock CSMS (6 ms drift p99, 137 MB RSS);
500 VCNs against CitrineOS. Above ~600 VCNs, CitrineOS's own RabbitMQ/RPC
throughput becomes the limit, not VCN Bench.

## Contributing

Report bugs and propose features through a GitHub issue or pull request.

## License

Apache License, Version 2.0. Copyright © 2026 UChicago Argonne, LLC.
See [LICENSE](LICENSE) for the full text and [NOTICE](NOTICE) for the
attribution notices of third-party components redistributed here.

Argonne National Laboratory, with a facility in the State of Illinois, is owned
by the United States Government, and operated by UChicago Argonne, LLC under
provision of a contract with the Department of Energy.
