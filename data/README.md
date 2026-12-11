# data/

This folder holds raw ChargeX measurement CSVs for 25 real commercial EVs,
used offline to fit the per-model parameters in
`vcn_runtime/ev_models_data.json` (ramp rate, response latency, dead band,
quantization step, noise). The simulator reads only that fitted JSON file at
runtime. It never reads these CSVs directly.

**Not included in the public release.** These are real third-party vehicle
measurements with no license or redistribution clearance on file. We publish
the fitted parameters derived from them, in `vcn_runtime/ev_models_data.json`.
We do not publish the raw traces.

If you have your own vehicle traces in the same format, fit new models with:
- `tools/validate_ev_models.py`
- `tools/ev_model_validation_e2e.py`
