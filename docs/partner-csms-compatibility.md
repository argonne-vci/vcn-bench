# Partner CSMS Compatibility Notes

We validated VCN Bench's OCPP 1.6J adapter against a partner CSMS, a third-party production
system, across four live runs in October 2026. The runs drove a pinned pool of up to 50
virtual charge points through the full adapter stack: WebSocket connection, HTTP Basic
authentication, BootNotification, Authorize, StartTransaction, MeterValues, and
StopTransaction.

This document names the product as **the partner CSMS**, version **unknown**, environment
**production**. The operator typed these values in at the time of the runs; they are not
measurements VCN Bench made. VCN Bench never probes a connected backend for its product
name or version, and the run-manifest contract keeps a declared value out of any
compliance verdict. Keep that distinction in mind below: a run's `measured` block records
what happened; its `operator_declared` block records a label someone typed.

## Validation Runs

| Run | VCN count | Duration | Endpoint | `execution.status` | Scorecard | SetChargingProfile count |
|---|---|---|---|---|---|---|
| 6-VCN smoke | 6 | ~11 min | `<partner-csms-endpoint>` | `completed` | produced (FAIL overall — see Known Issue below) | 0 |
| 50-VCN, attempt 1 | 50 | ~31 min | `<partner-csms-endpoint>` | `failed` | produced (FAIL) | 0 |
| 50-VCN, retry | 50 | ~31 min | `<partner-csms-endpoint>` | `failed` | produced (FAIL) | 0 |
| 25-VCN probe | 25 | ~31 min | `<partner-csms-endpoint>` | `failed` | produced (FAIL) | 0 |

Only the 6-VCN run started every session in its fleet successfully. The Known Issue
section below covers the three larger runs: the 50-VCN retry delivered real, sustained
energy to just over half its fleet before rejecting the rest, and the other two runs
rejected either the whole fleet or none of it. No run at 25-VCN or 50-VCN scale reached
`execution.status: "completed"`.

## What Worked

- **HTTP Basic authentication on the WebSocket upgrade.** The vendor's endpoint accepted a
  per-identity credential, attached at socket construction, for every identity across all
  four runs. A standalone, single-connection diagnostic (described under Known Issue
  below) confirmed that a registered identity's credential opened a connection cleanly,
  outside the normal adapter code path.
- **The pinned identity pool concept.** Every run reused a fixed set of registered
  charge-box identities without re-registration. A reconcile-before-create registration
  pass reported the pool as fully present and idempotent on every repeated check.
- **Staged registration.** We registered the pool in two stages, a small stage first and
  then the remainder, so a mistake in the smaller stage would be cheap to recover from.
  Both stages completed without incident. See Observed Limits for the larger stage's rate
  behaviour.
- **Session establishment, MeterValues, and metering, when Authorize succeeded.** Every
  VCN that received an `Accepted` Authorize response opened a transaction, flowed
  continuous MeterValues for its full session, and closed out cleanly. This held for all 6
  VCNs in the smoke run and for the 26 VCNs that succeeded in the 50-VCN retry, which
  together delivered real, measured energy over sustained real-time sessions. No VCN that
  authorized successfully ever failed later in its session.
- **Scorecard and audit-pack generation.** All four runs produced a complete scorecard and
  a complete, checksum-verified audit pack, regardless of whether the run succeeded or
  failed. Pack construction does not depend on the run's outcome.

## What Needed a Workaround

- **A duplicated path segment in the WebSocket connection URL.** The vendor's own edge
  gateway rejected the first live connection attempt with a plain HTTP 404, before
  authentication was ever reached. A minimal, single-identity, two-attempt diagnostic
  opened a raw WebSocket connection outside the normal scheduler and adapter code path,
  sent no OCPP frame, and isolated the cause to this project's own scenario-emission
  tooling: the vendor's documented onboarding value already includes the routing segment
  the tooling was appending a second time. The fix touches only this project's own
  URL-construction code. The vendor's endpoint was never at fault, and the vendor needed
  no change. The next live run confirmed the fix, and a regression test now covers it.
- **Session-window and profile-wait overrides, applied at import time.** For every
  scenario run against the partner CSMS in this validation, we lengthened the session
  duration (from each scenario's own short default to several minutes or more) so a
  delayed, vendor-initiated charging-profile dispatch would have a real chance to arrive
  before the session ended. We also disabled the scenario's own internal "wait for a
  charging profile before starting" behaviour, so no VCN would block indefinitely if the
  vendor chose not to send one proactively. Both changes were necessary preconditions for
  a clean observation, not evidence of a problem.
- **None of this project's other fail-loud API-shape guards tripped.** Guards exist for an
  unexpected create-response shape, an unexpected list-pagination shape, and a partial
  registration failure mid-burst. None of the three fired during either registration
  stage. That the guards held on first live contact is itself a finding worth recording,
  not an absence of one.

## Known Issue: Fleet-Scale Reliability

**Small fleets work reliably. Larger fleets do not, and this project has not identified
why.**

The 6-VCN run succeeded: every VCN authorized, started a session, and delivered metered
energy for the full window. Three separate runs at larger scale did not repeat that
result:

- A 50-VCN run in which the CSMS accepted **none** of the 50 VCNs' Authorize attempts. It
  rejected every one, from the first response onward.
- A second 50-VCN run, later the same day with a fresh seed, in which the CSMS accepted
  **26 of 50** VCNs. Those 26 delivered real, sustained charging: full sessions, real
  metered energy, clean session close for every one. The CSMS rejected the other 24 in a
  sharp, clustered burst immediately after the 26th acceptance.
- A 25-VCN run, smaller than either 50-VCN attempt, to test whether a smaller fleet would
  pass below whatever threshold the second 50-VCN run seemed to suggest. It did not: the
  CSMS accepted **none** of the 25 VCNs' Authorize attempts.

Three attempts produced three different outcomes, with no fleet-size pattern connecting
them. This rules out the simplest explanations:

- **Not this project's own adapter code.** The rejection is a normal, well-formed protocol
  response (an Authorize call answered with a rejection status), not a connection failure,
  a timeout, or a thrown exception in the rejected path. The identical authorization
  credential worked in the 6-VCN run and for 26 of 50 VCNs in the second 50-VCN run, which
  rules out a simple "this credential stopped working" explanation.
- **Not one of this project's own abort conditions.** None of these runs hit an HTTP error
  or a connection-level failure. Every run reached its full scheduled session window on
  its own.
- **Not simply a function of fleet size.** The smaller 25-VCN fleet performed worse (zero
  acceptances) than the larger 50-VCN fleet had in the preceding attempt (26 acceptances),
  the opposite of what a simple capacity ceiling would predict.

We tried a read-only check of the vendor's own account/credential records for an
explanation (whether the shared credential used across these runs shows as disabled,
expired, or otherwise changed between runs), and it did not succeed: the relevant vendor
API path requires an authentication step this project's existing credentials cannot
satisfy, and obtaining the missing piece would require a different kind of API call than a
read-only check. We attempted no further investigation into the vendor's own systems.

**This is an open item.** We have not identified the cause, and this evidence does not
speculate further. A fleet of 6 VCNs works reliably against this vendor. A fleet of 25 or
50 VCNs works completely, partially, or not at all, and resolving that inconsistency needs
the vendor's own side.

## The four open API questions, answered

### 1. Does the registration-create response nest the generated secret under a wrapper?

**Observed: no.** The response envelope returns the generated secret as a direct,
top-level field, with no nesting under any sub-object. The shape of a successful
registration confirms this: this project's own registration tooling reads the secret as a
direct top-level field with no fallback path, and a run that received a nested shape
instead would have aborted and left zero usable credentials on disk. That is the opposite
of what happened.

### 2. Does the registration-list endpoint paginate?

**Observed: no pagination-shaped field.** Every live list call during this validation
covered the full pinned pool, and none returned a cursor, page-token, or similar
pagination field. The reported counts stayed consistent across repeated calls.

### 3. Is there a rate limit on a many-item registration burst?

**Observed: no rate limit at the rate exercised.** A single burst of several dozen
sequential, one-at-a-time registration calls completed with zero rate-limit responses and
zero partial failures. We did not separately measure the exact calls-per-second rate, so
this reports no number, only that a plain, unthrottled sequential loop hit no rate limit
at whatever pace it produced.

### 4. What does the archive/teardown endpoint return?

**Out of scope, and still open.** Archiving a registered identity is a real, consequential
operation against a partner's production system, not something to exercise just to close
out a checklist item. This validation made no archive/teardown call.

## skipScpWait for the partner CSMS

**Observed value: `true`.** Two separate real-session observation windows back this up:
the 6-VCN run's full session (several minutes of continuous, active charging for all 6
VCNs) and the 26 VCNs that reached real charging during the second 50-VCN attempt (also
several minutes of continuous charging). In both windows the vendor sent zero unprompted
charging-profile dispatches. This project's own adapter never requested or waited for one
during either window, so the observation reflects only what the vendor chose to send on
its own.

The two runs in which no VCN reached a real session (the first 50-VCN attempt and the
25-VCN probe) also show a zero count for this field. We do not treat that zero as
additional evidence: neither run had an active session for the vendor to issue a profile
against, so a zero count there says nothing about the vendor's behaviour.

**`skipScpWait: true` is the documented value for this vendor**, scoped to the two
observation windows above. A longer session, a different scenario shape, or behaviour this
validation did not exercise could still reveal a dispatch this evidence missed.

## Observed Limits

- **Registration rate:** we observed no rate limit on a several-dozen-item sequential
  registration burst (see open question 3 above).
- **Enrollment at larger fleet sizes:** the connection-and-boot handshake succeeded across
  every fleet size tested, including the larger 50-VCN attempts. A small number of VCNs
  per larger run (a handful out of fifty) did not produce a boot-handshake telemetry
  record, despite otherwise proceeding through the rest of their connection sequence. This
  is a minor, unexplained timing quirk with no observed effect on which VCNs went on to
  authorize successfully.
- **Wall-clock behaviour:** every run, whether it succeeded or failed, ran to its full
  scheduled session window with no sign of this project's own platform straining under the
  load. Resource usage and internal timing stayed within normal bounds at every fleet size
  tested.
- **This vendor is a different backend from any other CSMS this project has validated
  against; do not read its figures against the other's.** A different, previously
  validated CSMS backend has its own separately documented throughput ceiling and stall
  point under sustained load. None of those figures describe this vendor, come from any
  run in this document, or apply here. Nothing shows the two backends sharing a failure
  mode, and conflating them would misrepresent both.

## What This Evidence Does Not Say

- **This validation exercised no site power limit and no third-party
  dispatch-optimization layer against this vendor.** Every run recorded its
  site-limit-injection status as `not_attempted` and its cap-provenance as unverified.
  Those are the correct values for a run that never requested a site cap, not a defect or
  a missing feature.
- **This validation did not test curtailment behaviour.** Nothing here demonstrates how
  this vendor's fleet responds to an imposed and later lifted power limit.
- **This validation never exercised archival/teardown of a registered identity** (see open
  question 4).
- **The declared CSMS product and version are the operator's own claims, typed in at run
  time, not measurements.** This project never probes a connected backend for its identity
  or version, and nothing here independently confirms either value.
- **This validation did not meet VRUN-02's full completion criterion: a large-fleet run
  reaching a completed status.** Three separate attempts at 25- and 50-VCN scale produced
  three different, partial-or-worse outcomes (see Known Issue above). We could not trace
  the mechanism behind this project's own internal `failed` status marking, even on the
  run that delivered substantial real energy, to a specific logged cause; a separate,
  pre-existing gap in how this project records the detail behind a failed scheduled action
  blocks that. This validation resolved neither issue. We chose to publish this evidence
  with that gap documented, rather than continue attempting further live runs against a
  partner's production system.

## Evidence Retention

The full raw evidence behind this document, audit packs, unredacted telemetry, and the
resolved scenario configuration for every run described above, stays **untracked**,
outside this repository's published history, and **out of this project's public
release**. Every file in that raw evidence carries the real connection endpoint, the real
registered identities, or both, so none of it is safe to publish as-is. Only those with
direct access to the machine that produced it can reach that raw evidence.

Anyone with that access can locate the four runs in this document by their run
identifiers (opaque identifiers internal to this project's own run-tracking database, not
vendor-assigned values): `7939e78a-731a-499d-8d66-70d3e7dec8fa` (6-VCN smoke),
`60e84d4f-1b5e-45db-a7db-84de19673105` (50-VCN, attempt 1),
`6871e3bb-2624-47bd-8ef7-accd3949b52d` (50-VCN, retry), and
`709ff01b-405c-4451-9000-dc363a581055` (25-VCN probe).
