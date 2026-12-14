# Future changes (not active)

This directory holds change proposals that depend on a later release and are intentionally parked.
They are excluded from `openspec list`; move one back to `openspec/changes/` (or re-scaffold it) when work starts.

- `vision-motion-analysis`: proposal-only; depends on gateway-topology-3-1; parked 2026-11-07.
  Review 2026-11-30: split into two changes — `blender/render-passes` first, 2D/3D analysis later; it does not block releases ([REVIEW-2026-11-30.md](vision-motion-analysis/REVIEW-2026-11-30.md)).
  Naming note (2026-12-14 audit): the proposal's `run` / `see` / `op` are 3.1-era names — today they are `blender_job` / `blender_see` / `blender_op`, and the model surface is 7 tools (`blender_tx` split out), not 6.
