# Changelog

All notable changes to this project are documented in this file.

## [1.8.0] - 2026-11-24

### Changed

- Reworked the dashboard and run-detail UI around a new visual design system (consistent tokens, typography, and chart styling).
- Replaced the sidebar navigation with a top navigation bar and account menu.
- Rebuilt the Live Dashboard idle state, power charts, and fleet view.
- Redesigned the scorecard, run record, AI analysis, and anomalies panels.
- Added responsive table layouts and consistent wording across all screens.
- Replaced custom icons with a standard icon set and added a new app logo and favicon.

## [1.7.0] - 2026-10-29

### Added

- Run provenance tracking: every run now records the CSMS endpoint, seed, concurrency, sample interval, and site cap actually used, separate from what was requested.
- Per-VCN charging-station identity overrides, so a simulated vehicle can match an identity already registered on a real charging station management system (CSMS).
- Validated integration with a real production CSMS at small fleet scale (6 vehicles).
- Site-limit and per-vehicle configuration now flow through to the Opti-VGI dispatch sidecar.
- An automated web UI audit tool that logs in, walks every page, and checks for accessibility and console errors.

## [1.6.0] - 2026-09-22

### Changed

- Reduced the built-in scenario template set from 13 to 6, each with a distinct purpose; all run successfully out of the box.
- Added per-vehicle charging-station identity assignment for compatibility with pre-registered charging stations.
- Project adopted the Apache-2.0 license (UChicago Argonne, LLC).

### Fixed

- Removed a leaked third-party production CSMS endpoint from shipped example scenarios.

### Removed

- Deleted unused legacy Python scoring code (already fully ported to TypeScript in an earlier release).

## [1.5.0] - 2026-08-10

### Security

- Security hardening pass: security headers, a CORS fix, rate limiting on login/registration/run-creation/uploads, cross-organization access checks, upload size limits, and dependency patches.

### Fixed

- Corrected the safety-envelope-violation metric to compare actual dispatched commands against the site cap (it previously compared the wrong data).

### Added

- A banner that warns when a run's telemetry is truncated at the 50,000-event cap.

## [1.4.0] - 2026-08-05

### Added

- A visual scenario-authoring studio: builder with a live demand chart, EV model browser, and session editor.
- Redesigned scorecard with pass/fail status per category and detailed per-metric breakdowns.
- An energy baseline metric comparing managed vs. unmanaged charging.
- Tamper-evident audit packs: a signed export bundle with checksums that can be re-uploaded for verification.
- Dynamic site-limit scheduling in the scenario builder, dispatched live through the Opti-VGI sidecar.

## [1.3.0] - 2026-07-13

### Added

- An audit-record CLI export: per-protocol-message CSV/JSON records with request/response pairing and timing.
- A local, reproducible test stack (CitrineOS + Opti-VGI mock).
- AWS EC2 deployment, preflight-check, and teardown scripts for scale testing.

### Changed

- Validated fleet scale up to 1,000 simulated vehicles against a real CSMS; identified and documented the scaling bottleneck.

## [1.2.0] - 2026-06-17

### Added

- "Fleet mode" scenario builder: define a fleet of charging sessions directly (arrival time, departure time, state of charge) instead of hand-authoring protocol messages.
- A demand envelope preview chart that renders up to 1,000 simulated vehicles in under 200ms.
- A load-profile importer: upload a CSV of real demand data and auto-generate a matching fleet scenario.

### Fixed

- Several consistency fixes between the scorecard, the run comparison view, and the underlying data.

## [1.1.0] - 2026-06-16

### Added

- PostgreSQL-backed scenario and run storage.
- A full TypeScript scoring engine (6 categories), replacing an earlier Python implementation.
- Per-vehicle EV model selection (25 models) with bulk randomization.
- A visual scenario builder with drag-and-drop timeline editing.
- A run comparison view.

## [1.0.0] - 2026-03-11

### Added

- Initial release: OCPP 1.6J protocol adapter, simulation engine, and scoring system.
- A real-time React dashboard: live fleet monitoring, scorecards, configuration UI, and a protocol log viewer.
- A six-category metrics system (reliability, responsiveness, fleet performance, energy, interoperability, platform health).
- Validated at 1,000 simulated vehicles against a mock CSMS and 500 against a real one (CitrineOS).
