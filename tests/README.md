# Tests

Three layers, one rule: a test belongs to the cheapest layer that can still catch the defect.
The layers are Unit, Integration, and End-to-end. A "legacy" selftest script is **not** a fourth layer:
those scripts were retired from the default chain and every one is mapped in
[MIGRATION.md](MIGRATION.md).

## Unit

`tests/unit/js` (Vitest) and `tests/unit/python` (pytest).

Unit tests never start Blender, the HTTP backend, the add-on socket, a browser, or a DSH
process; no real network, no fixed ports, no `process.exit`. They cover pure logic, contracts,
fixtures and static source guards.

Run: `npm run test:unit`, `npm run test:contract`, or `npm run test:python`.

## Integration

`tests/integration/js` and `tests/integration/python`.

Integration tests may start the local backend (`lib/runtime/gateway.js`), the fake add-on socket, or a
fake DSH host context, but never a real Blender GUI. Ports are ephemeral, every server is stopped
in a fixture, and assertions are explicit (no retrying to hide flakes).

Run: `npm run test:integration`.

## Release artifact parity

Run `npm run build`, then `npm run test:release-parity`. The release gate imports the emitted
JavaScript in a separate plain Node process and compares the facade, catalogs, routes and
representative tool responses with current TypeScript source and the checked-in release contracts.
It neither builds nor falls back to source if an output is missing.

`npm run test:parity` remains the historical TypeScript-migration diagnostic against its
pre-TypeScript Git baseline. The v4 tool and route contracts deliberately differ from that
baseline; the current release gate does not require the historical object.

## End-to-end

`tests/e2e/blender` and `tests/e2e/gui`.

Real Blender 4.2 and the packaged add-on, plus a GUI/backend probe. These tests are gated with
`pytest.mark.blender` / `pytest.mark.gui` and are excluded from the default collection by
`pyproject.toml`. They run on release machines, not in pull-request CI.

Current end-to-end shape:
- H native headless modules: `tests/e2e/blender/native/*.py` run inside Blender by
  `native_runner.py`; host launcher `test_native_e2e.py`.
- G native GUI modules: `tests/e2e/gui/native/*.py` need a real window (OpenGL capture);
  host launcher `test_native_gui.py`.
- B host-side backend test: `tests/e2e/gui/test_qc_backend.py` talks HTTP to a running backend,
  no Blender; skips with a reason when the backend is absent.
- M manual probe: `node tools/gui-channel-probe.mjs` against a GUI Blender + add-on + backend.
- E extension install/upgrade smoke: `node tests/e2e/addon_extension_install.mjs` (needs `DSH_BLENDER_EXE` and the `v3.0.6` tag for the legacy starting point; checks `bl_ext.*`, 3.0.0/protocol 12 and the Gateway handshake).

The archived-case/wrapper intermediate was removed (see `MIGRATION.md`).

Headless + add-on: `DSH_BLENDER_EXE=/path/to/blender npm run test:e2e`
GUI + backend: `DSH_BLENDER_EXE=/path/to/blender npm run test:e2e:gui`

## Default run

`npm test` = Vitest (unit + integration) + pytest (unit + integration, `blender`/`gui` excluded).
`node scripts/test.mjs <mode>` selects a slice; the modes are `all` (default), `python`, `unit`,
`integration`, `contract`, `extension-unit`, `python-static`, `e2e`, `e2e:gui` (there is no `js` mode).

## Fixtures and helpers

`tests/fixtures` holds stable snapshots (`capability.lock.json`, `plan_readonly.baseline.json`).
`tests/helpers` holds the fake add-on/backend/DSH context, the `bpy` stub, docs helpers, and the
shared `backend.ts` process harness. Keep helpers free of assertions.

## Adding a test

1. Pick the layer by dependency, not by convenience.
2. Put the file under `tests/<layer>/<js|python>/` with a descriptive name.
3. Reuse `tests/helpers`; add a fixture only when two tests need the same non-trivial setup.
4. Never use `retry`, a bare `skip`, or `pyproject.toml` overrides to make a red test green.
