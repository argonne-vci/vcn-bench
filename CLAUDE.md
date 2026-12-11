# VCN Bench - Project Instructions

## Running the Project

- **Dev server:** `npm run dev` (tsx)
- **CLI:** `npx tsx tools/vcn-bench.js` or `npm run cli --`. `run` takes `--scenario`, `--out` (both required), `--seed`, `--csms`, `--no-zip`. `--csms <ws-url>` overrides the scenario's `adapter.options.csms_url` before `resolved_scenario.json` is written, so the artifact records the endpoint actually used; it errors out on a non-`ws(s)://` URL and on a scenario with no `adapter:` block (that runs on the stub adapter and never connects).
- **Tests:** `npm test` (Vitest)
- **Type check:** `npm run check` (tsc)
- **Mock CSMS:** `npm run mock:csms` (port 9000)
- **Schema changes: do NOT run `npm run db:push`.** `connect-pg-simple` creates the
  `session` table (`server/auth.ts:7,262`) and it is deliberately absent from
  `shared/schema.ts`, so `drizzle-kit push` reports it as drift and offers to DROP it —
  which logs every user out. Instead: write `migrations/NNNN_*.sql` by hand, register the
  tag in `migrations/meta/_journal.json`, and let `runMigrations()` apply it at server
  boot (`server/db.ts:13`, called from `server/index.ts:131`). Separate DDL statements
  with `--> statement-breakpoint`.
- **Environment:** see `.env.example` for every variable `server/` reads, with defaults. Copy to `.env` (gitignored). Two that bite: `ADMIN_USER` gates admin bootstrap *and* template seeding (`server/index.ts:72-74` returns early without it), and `SEED_CSMS_URL` must be set or the boot-time template upsert rewrites your seeded scenarios to a non-routable placeholder.

## Architecture

### Adapter Modules (adapters/ocpp16j/)
The OCPP 1.6J adapter is decomposed into 4 focused TypeScript modules wired by a thin orchestrator:
- `session_manager.ts` — Session lifecycle, SCP waiters, energy targets (3 Maps)
- `profile_manager.ts` — Charging profile storage and envelope computation (7 Maps)
- `ocpp_messaging.ts` — WebSocket lifecycle, CALL framing, heartbeat (5 Maps)
- `physics_integration.ts` — MeterValues loop, physics simulators, energy (6 Maps)
- `index.ts` — Thin orchestrator wiring the 4 modules; owns boot, session start/stop, action dispatch
- `ev_physics_simulator.ts` — Supporting class, not one of the 4: the `EvPhysicsSimulator` that drives all power output (see Unified physics model below)

Each module owns its Maps exclusively and exposes a `cleanup(vcnId)` / `clearAll(vcnId)` method.

### Server Modules (server/)
The Express backend provides auth, REST API, simulation bridge, and real-time WebSocket broadcasting:
- `auth.ts` — JWT + Passport local strategy, `requireAuth` middleware, `hashPassword`/`comparePassword` (singular — see `server/auth.ts:34`), login rate limiting
- `routes.ts` — REST endpoints with `apiError(res, status, code, message, details?)` helper for consistent `{ error: { code, message } }` envelopes
- `storage.ts` — `IStorage` interface with `MemStorage` (Map-based) and `DrizzleStorage` (PostgreSQL) implementations; user/org/run CRUD with pagination/filtering/sorting
- `bridge.ts` — Wraps CLI execution pipeline for HTTP use; acquires the single-run guard synchronously before the first `await` (`runGuard.acquire(runId)` at `bridge.ts:181`), cancel support, path traversal prevention, no `process.exit()` calls; calls broadcaster at 5 lifecycle points (tap, start, notify-start, notify-end, stop)
- `runGuard.ts` — Singleton owning active-run state and the cancellation flag. Extracted from `bridge.ts` so `bridge` and `routes` can share run state without `routes` importing the whole bridge module. API: `acquire`/`release`/`cancel`/`isActive`/`isCancelled`/`getActiveRunId`. Note `broadcaster.ts:69` keeps its own separate `activeRunId` for snapshot routing — the two are distinct
- `broadcaster.ts` — Socket.IO server on `/dashboard` namespace with JWT auth middleware, 2-second wall-clock broadcast tick (`setInterval`), fleet snapshot assembly with server-computed aggregates, 200-entry OCPP message ring buffer, and run lifecycle events (`run_started`, `run_ended`)

### Key Patterns
- **Owned Maps:** Each module is sole owner of its Maps — no direct Map access from other modules
- **Cleanup contract:** `_cleanupConnection` calls all 4 module cleanups on WebSocket close
- **Physics warm-up:** Physics simulator MUST be created before `_applyEffectiveEnvelope` so the warm-up call latches the initial target
- **Unified physics model:** Single `EvPhysicsSimulator` drives ALL power output — both the scheduler's 50ms loop (via `vcn.physicsUpdater` injection) and MeterValues (reads `vcn.currentPowerKw`). The adapter injects a physicsUpdater closure on session start; the VCN's simple ramp fallback only activates for stub adapter scenarios without ev_model_params.
- **Co-located tests:** Test files live next to source (e.g., `session_manager.test.ts` beside `session_manager.ts`).
- **Nominal voltage is validated, and 230 V is NOT legal:** `shared/voltage.ts:30` defines `NOMINAL_VOLTAGES = {120, 208, 240, 277, 480}` and THROWS if a scenario's `model.nominal_voltage_v` is outside it. NA L2 split-phase 240 V is the default everywhere; a bare `230` in an ampere→kW path is a regression. 16 A → 3.84 kW.
- **API error envelope:** All error responses — including the global catch-all handler in `server/index.ts` — use `{ error: { code, message } }` format. Route handlers use `apiError()` helper; global handler inlines the envelope with code `"INTERNAL_ERROR"`
- **Fire-and-forget bridge:** `bridge.startRun()` is not awaited in route handler; only `storage.createRun()` runs before the 202 response
- **Single-run guard:** `runGuard.acquire(runId)` is the first statement in `bridge.startRun`, called synchronously before any `await`, to prevent TOCTOU race conditions. The mutable state lives in `server/runGuard.ts`, not in `bridge.ts`
- **Broadcaster lifecycle:** Bridge owns broadcaster lifecycle — `registerTelemetryTap` before `startBroadcasting`, and in the `finally` block `broadcaster.stop()` precedes `runGuard.release()`
- **Single broadcast tick:** One `setInterval(broadcastTick, 2000)` drives all broadcasting — no per-VCN timers. One `fleet_snapshot` emit per tick regardless of VCN count
- **OCPP message tap:** `TelemetryWriter.onMessage` callback set by broadcaster via `registerTelemetryTap` — captures `adapter.sent`/`adapter.received` events into bounded ring buffer
- **Dashboard namespace auth:** JWT middleware on `dashboard.use()` (not `io.use()`) — Socket.IO v3+ requires namespace-level middleware for namespace protection
- **Per-VCN idTag:** `perVcnIdTag: true` uses `vcn.id` as idTag instead of shared idTag — useful for a CSMS that mishandles a `concurrentTransaction` flag on shared idTags
- **Skip SCP wait:** `skipScpWait: true` skips the 5s SetChargingProfile waiter after StartTransaction — for a CSMS that doesn't send SCP automatically
- **Quantization output-only:** `EvPhysicsSimulator.getCurrentPowerKw()` applies quantization to the reported value only — NOT to the internal `currentPowerKw` accumulator. Quantizing the accumulator permanently stalls slow-ramp VCNs at 0 kW when ramp increment < quant_step/2 per tick.
- **session.ev_model_config telemetry:** Emitted per VCN in `_handleSessionStart` immediately after the simulator is created. Fields: `model_name` (null = default), `ramp_rate_up/down_kw_per_s`, `response_latency_s`, `dead_band_a`, `quantization_step_a`, `noise_std_a`, `voltage_v`. Use this for post-hoc debugging without DB access.

## Scale Testing

- **CLI:** `npx tsx tools/vcn-bench.js scale-test --csms <url> --vcns <n> --duration <s>`
- **Flags:** `--concurrency <n>` (parallel handshakes, default 1), `--skip-scp-wait` (skip SCP waiter)
- **Mock CSMS:** 1000 VCNs PASS with high concurrency (6ms drift P99, 137MB RSS)
- **Concurrency wiring:** `--concurrency` is wired end-to-end through UI → bridge → adapter semaphore. The semaphore gates simultaneous BootNotification sequences. CRITICAL: concurrency only helps if `enroll_window_ms` is 0 — staggered enrollment (e.g. [0, 30000]) dispatches VCNs sequentially so the semaphore never sees more than 1 in-flight. Set `enroll_window_ms: 0` to fire all VCNs at once and let the semaphore be the throttle.
- **EC2 deploy (optional, for your own lab environment):** `bash tools/internal/ec2-deploy.sh --key-name <aws-key> --key-pem <path.pem> --region <r> --i-have-budget-approval` launches an instance, installs Docker, and brings up a CitrineOS + Opti-VGI stack for scale testing against a real OCPP CSMS. Human gate: script refuses to launch without `--i-have-budget-approval` and prints instance type + $/hr + region first. These scripts are provided as a reference lab setup, not a managed service — point them at your own AWS account.
- **EC2 preflight:** `bash tools/internal/ec2-preflight.sh --host <ec2-ip> --key-name <path.pem>` runs health checks against the stack before a scale-test run.
- **EC2 teardown:** `bash tools/internal/ec2-teardown.sh --host <ec2-ip> --key-name <path.pem> --instance-id <i-xxx> --region <r> [--security-group-id <sg-xxx>]` snapshots logs + a database dump, then terminates the instance.
- **Sizing:** See `docs/ec2-sizing.md` for instance-type rationale and per-service RAM budget.

## Opti-VGI Dynamic Site Limits

Dynamic site-limit pipeline: scenario builder authors site-limit blocks → YAML
`site_limit_schedule` key → `server/bridge.ts:291-367` POSTs to the `optivgi-sidecar` →
Opti-VGI reads the active kW cap → dispatches SetChargingProfile to the fleet.

### The CitrineOS/Opti-VGI stack is meant to run on a remote host, not your laptop

If you stand up CitrineOS + Opti-VGI for scale testing, run it on a server (cloud
instance or lab box), not your local machine — it's a multi-container RabbitMQ/Postgres
stack that competes with your dev server for resources. `tools/internal/` has
Docker Compose files and setup scripts for a reference deployment.

```bash
ssh -i <key.pem> ubuntu@<host> 'cd <repo> && sudo docker compose -p vcn-bench \
  -f tools/internal/docker-compose.citrineos.yml \
  -f tools/internal/docker-compose.optivgi-overlay.yml \
  -f tools/internal/docker-compose.ec2-hardening.yml \
  up -d --wait'
```

- **All THREE `-f` overlays, every time.** Omitting `ec2-hardening` silently drops
  connection-limit patches needed at scale.
- **`-p vcn-bench` is required.** Without it Compose picks a different project name and you
  get "container name already in use".
- Normally you don't type this by hand: `tools/internal/ec2-deploy.sh` runs it, then
  `tools/internal/citrineos-init.sh`, which MUST re-run after every `compose up`.
- `tools/internal/local-stack-up.sh` exists for a local-only smoke test (no hardening
  overlay) — useful for development, not for scale evidence.

**Sidecar** (`tools/optivgi-sidecar/app.py`, Flask): host `5100` → container `5000`.
Not to be confused with Opti-VGI's own `app.py`, which has no HTTP server — reach it
via SSH + `docker inspect`, never HTTP.
- `POST/GET/DELETE /site_limit_schedule` — set / read active cap / clear
- `kw: 0` is valid (full curtailment) and must not be rejected
- State file `/tmp/optivgi_schedule.json`, atomic `os.replace()` writes, path
  overridable via `OPTIVGI_STATE_FILE`
- Falls back to `SITE_POWER_LIMIT_KW` (default `50`) when no schedule is active
- Bridge side: `OPTIVGI_SIDECAR_URL` defaults to `http://localhost:5100`. If your sidecar
  lives on a remote host, tunnel it over SSH rather than exposing port 5100 publicly.
  Dispatch is gated on whether the run's CSMS target looks like a remote/EC2-style host
  (`isEc2CsmsUrl()`, `server/urlSanitize.ts` — true for a raw IPv4 host, false for a DNS
  name or `localhost`), not on `OPTIVGI_SIDECAR_URL`'s own hostname. The same gate covers
  both `/site_limit_schedule` and `/vcn_config`. If the CSMS target needs dispatch but the
  tunnel isn't actually up, injection fails (not skips) and that's recorded in
  `run_manifest.json` as `site_limit_injection.status: "failed"` /
  `vcn_config_injection.status: "failed"` — the run proceeds uncapped either way.

**Bridge behavior:**
- Schedule present → POST, logs `[bridge] Site limit schedule pushed to sidecar (N steps)`
- No schedule (key absent, `null`, or `[]`) → fires DELETE so a previous run's schedule cannot
  leak into this one
- **Malformed schedule → the run FAILS before any request is sent.**
  `validateSiteLimitSchedule()` rejects a non-list, a non-object step, a negative or
  non-numeric `offset_s`/`kw`. `kw: 0` is valid — full curtailment — so this is a shape
  check, never a truthiness check.
- Sidecar unreachable → logs `[bridge] site-limit schedule injection failed:` and the run
  proceeds anyway (deliberate silent-skip; do not turn this into a hard failure)
- **The outcome is recorded, not just logged.** A completed bridge run writes
  `site_limit_injection: {status, steps, sidecar_url, error}` into `run_manifest.json`, where
  `status` is `applied` \| `failed` \| `not_attempted`. It is **fail-closed** — the value starts
  at `failed` when a schedule is present and flips to `applied` only on a 2xx. A `null` block
  means **unknown** (CLI/loadtest paths, and any run predating the field) and must never be read
  as `applied`. Schema: `docs/contracts/run_manifest.md`.
- **Nothing downstream may claim compliance against a cap that was not dispatched.**
  `ai-summary.json` carries `cap_provenance: {source, injection, verified}`; `verified` is true
  only when the cap came from a `site_limit_schedule` AND the sidecar acknowledged it. A cap
  declared in the scenario is *never* verified — nothing dispatches it. When `verified` is
  false, `buildSystemPrompt` (`server/aiAnalysis.ts`) prefixes an `UNVERIFIED CAP` block,
  relabels caps "requested", and strips both compliance verdicts; the run-detail AI Analysis tab
  does the same on screen. **Do not derive an "applied" cap from
  `dispatch.command_sent`** — the bridge emits those from the scenario's own timeline setpoints,
  so it is circular.

## Testing

- **Framework:** Vitest, ESM-first, `pool: 'forks'` for test isolation
- **Time arithmetic:** Use `i * DELTA_S` (index-based) not `t += DELTA_S` (accumulation) to avoid float drift
- **Mock CSMS:** In-process `WebSocketServer` for protocol tests, port-per-test to avoid conflicts
- **Clock injection:** `getNow`/`getClockSpeed` dependency injection for deterministic timer tests
- **Rate limiter isolation:** Use `loginRateLimiter.resetKey("127.0.0.1")` in `beforeAll` to isolate rate limiter tests from shared MemoryStore state

## CI/CD

- **Platform:** GitHub Actions (`.github/workflows/ci.yml`)
- **`test`** (`node:22-bookworm-slim`): `npm ci` → `npm run lint` → `npm test` → `npm run check`. Blocks merge on failure.
- **`build`** (`node:22-bookworm-slim`): `npm run build`, then it BOOTS `dist/index.js` and probes it via `script/ci-smoke.mjs`, plus `script/ci-worker-smoke.mjs` for the two spawned workers. Do not reduce it to `npm run build` — the bugs it catches all fail at boot or later, not at compile.
- **`python-test`** (`python:3.12-slim`): `uv sync --locked` → `pytest tools/optivgi-sidecar/test_app.py tools/internal/test_optivgi_app_override.py`. Separate job so a Python fault cannot mask a JS failure, or the reverse. Needs no Node. `--locked` (not `--frozen`) fails on lock drift instead of installing a stale set.
- **`audit`:** `npm audit --audit-level=high` (`continue-on-error: true` — informational only).
- If you add a new Python test file, add it to the explicit pytest invocation in `ci.yml` — pytest's default discovery is not used.

## TypeScript

- **Target:** ES2022 in `tsconfig.json` (required for Map/Set iteration)
- **Two tsconfigs, both run by `npm run check`:** `tsconfig.json` is the editor/build view (`client/src`, `shared`, `server`; excludes tests). `tsconfig.check.json` covers everything including tests, since the base config leaves non-test files and test files unchecked. Add new top-level source dirs to BOTH.
- **Linting:** `eslint.config.js` (flat config, ESLint 9 + typescript-eslint). `npm run lint`, `npm run lint:fix`. Deliberately correctness-only — no formatting rules, because the repo has no formatter and layout rules would drown the signal. Errors block CI; `no-explicit-any`, `no-unused-vars` and `react-hooks/exhaustive-deps` are warnings. Prefer `@ts-expect-error` over `@ts-ignore`: it fails when the suppression stops being needed.
- **This is a PARTIAL TypeScript migration — do not assume `.ts`.** TS-dominant: `server/`, `client/`, `adapters/` (only the stub adapter is JS), `metrics/` (`.ts` side), `tools/`, `shared/`. Still JavaScript with `.d.ts` shims: `core/` (zero `.ts` implementation files), `vcn_runtime/`, `scenario/`, `telemetry/`, `audit/`. Check the directory before assuming an extension.
- `metrics/` is TypeScript only. `server/bridge.ts` imports `computeScorecard` from `metrics/score.js` (resolves to `score.ts`).
- Callers use the `tsx` runtime for execution; CLI tools use a `#!/usr/bin/env npx tsx` shebang
- TypeScript bundler resolution maps `.js` imports to `.ts` source in module code
- **JS module declarations:** `.d.ts` shims exist for JS modules imported by TS — `adapters/stub/index.d.ts`, `scenario/actions.d.ts`, `scenario/generator.d.ts`, `core/contracts/telemetry_events.d.ts`, `core/utils/hash.d.ts`, `vcn_runtime/ev_models.d.ts`, `audit/builder.d.ts`. Update these if the JS exports change.

## React Dashboard Work

Keep UI work consistent with the design tokens and component patterns already
established in `client/src` — check `client/src/index.css` for the live token
set before introducing new colors, spacing, or typography values.
