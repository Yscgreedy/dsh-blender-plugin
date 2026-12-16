# scripts/ — developer tooling

This directory is the project's **engineering tool layer**. It is not product code and is not included in the
npm package. npm scripts in package.json call these files; tests live under tests/.

## Rules for new scripts

1. Name checkers check-<topic>.mjs, test runners test*.mjs, build steps build-*.mjs.
2. Exit 0 only on success; exit non-zero on failure. Write failures to stderr.
3. Do not write product files; temporary output goes under coverage/ or an OS temp directory.
4. Register the script in package.json or in an existing composed check. A script with no caller is dead.
5. Add one row to the table below with its caller and side effects.
6. Bootstrap scripts (build.mjs, typecheck.mjs, test.mjs, ensure-build.mjs) stay JavaScript. Do not make
   them TypeScript or import a compiled artifact before the build exists.

## Script inventory

### Build and packaging

| Script           | Purpose                                                                                      | Main caller                                | Writes                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------- |
| build.mjs        | Compile runtime, host, or all targets through tsc; optional client build                     | npm run build / build:host / build:runtime | lib/                                                                      |
| build-extension.mjs  | Build and verify the extension zip                                                               | npm run build:extension / check:extension          | extension zip                                                                 |
| build-client.mjs | Assemble modular `src/client/*.js` (or copy pre-wrapped entry) into lib/client.js with zero external deps; --check verifies freshness | build.mjs, check-build.mjs | lib/client.js |
| build.sh         | Deprecated convenience wrapper for optional DSH_CHECKOUT linking; canonical is npm run build | manual only                                | node_modules links, lib/ via build.mjs                                    |
| ensure-build.mjs | Ensure lib/ exists and is fresh before tests/checks                                          | imported by checkers and test helpers      | lib/                                                                      |
| gen-routes.mjs   | Render the GUI route table from config/routing.json; header carries the source hash          | npm run build                              | runtime/contracts/routes.generated.ts                                     |
| gen-local-ops.mjs | Render the no-GUI headless allow-list from config/local-ops.json into the runtime and host contract modules; header carries the source hash | npm run build | runtime/contracts/local-lane.ts, src/contracts/local-lane.ts |
| publish-extension.mjs | Upload one built extension version to extensions.blender.org (multipart version_file + release_notes); dry-run and token-missing fail closed | npm run publish:extension / Manual CD | network call only on a real publish |
| build-win-helper.mjs | Build and self-test the Windows hidden-desktop helper with MSVC; Windows only | npm run build:win-helper / Windows CI | tools/win-hidden-desktop/out/ |
| check-win-helper.mjs | Verify the staged helper's version, source commit, source/protocol, and sha256 against HEAD, then optionally that npm pack includes it | npm run check:win-helper / Windows CI / Manual CD | none (reads vendor/win-hidden-desktop) |
| gen-gateway-schema.mjs | Render the Gateway handshake constants (TS + Python) from config/gateway.json | npm run build / gen:gateway-schema | runtime/transport/gateway-schema.generated.ts, extension/dsh_blender_bridge/gateway_schema.py |
| gen-availability.mjs | Render the shared availability constants from config/availability.json | npm run gen:availability | generated availability modules (rendered by the script header) |
| gen-capability-lock.mjs | Regenerate tests/fixtures/capability.lock.json from the catalog; --check fails on drift | npm run gen:capability-lock / lint | tests/fixtures/capability.lock.json |
| gen-contracts.mjs | Generate the families section and host read-only op list from `runtime/catalog/data.ts` (`PLAN_CATALOG` and `PLAN_READ_ONLY_OPS`); leave `pythonTables` hand-written | npm run gen:contracts / lint | `config/contracts.json`, `src/tools/op/read-only.ts` |
| install-dsh.mjs | Install or update this checkout into a DSH profile (pack / link / reload / verify; merge-only copy, never deletes runtime/ext) | npm run dsh:install / dsh:link / dsh:reload / dsh:verify | profile package dir, .dsh-install-manifest.json |
| setup-ext.mjs | Check or install the optional external channels (glTF-Validator / Open3D) | npm run setup:ext / check:ext | runtime/ext/ (install mode only) |

### Test entry points

| Script                    | Purpose                                                                          | Main caller               | Writes                |
| ------------------------- | -------------------------------------------------------------------------------- | ------------------------- | --------------------- |
| test.mjs                  | One entry for unit, integration, contract, python, extension-unit and e2e modes      | npm test / test:*         | none (test temp dirs) |
| install-smoke.mjs         | Pack, install into a clean temp dir, load entry and check doctor/health          | npm run smoke:install     | temp install tree     |
| python_function_budget.py | Emit Python function line counts as JSON; invoked by the function-budget checker | check-function-budget.mjs | stdout only           |
| catalog_dispatch_keys.py | Extract literal Python dispatch keys (stdlib ast, no import) for the contract parity test | tests/unit/js/contract/catalog-dispatch-parity.test.ts | stdout only |

### Quality gates

| Script                      | Purpose                                                                      | Main caller                                  | Writes                                   |
| --------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------- |
| check-any.mjs               | Explicit-any AST gate                                                        | npm run lint / check:any                     | stdout only                              |
| check-behavior-matrix.mjs   | Validate the behavior coverage matrix against live catalogs (tools, routes, addon commands, plan ops) | npm run test:matrix | coverage/matrix artifacts when requested |
| check-build.mjs             | Verify lib/ is current and entry/client are synchronized                     | npm run check:build                          | stdout only                              |
| check-client-budget.mjs     | Per-file 600-line budget across `src/client/*.js` modules | npm run lint / check:client-budget | stdout only |
| check-coverage.mjs          | Single coverage gate: JS global/changed, critical/execution, Python, E2E     | npm run check:coverage                       | stdout only                              |
| check-doc-paths.mjs         | Check doc links, commands, inbound links and nonexistent path refs; --enforce ratchets against config/doc-links-baseline.json (orphan list intentionally empty) | npm run check:doc-paths / check:finalization | stdout only |
| check-exceptions.mjs        | Validate config/exceptions.json: kind enum, path exists, owned and unexpired | npm run lint / check:exceptions              | stdout only                              |
| check-plan-ids.mjs          | Inventory plan-ID-shaped tokens; warn by default, --enforce ratchets against config/plan-id-baseline.json | npm run check:plan-ids | stdout only |
| check-ports.mjs             | Reject the legacy 9877 Gateway default in current docs/config; tests, archives and migration history are exempt | npm run lint | stdout only |
| check-routes.mjs            | Assert the generated route tables match config/routing.json byte for byte    | npm run check:routes                         | stdout only                              |
| check-local-ops.mjs         | Assert both generated local-lane modules match config/local-ops.json byte for byte | npm run lint / check:local-ops | stdout only                        |
| check-function-budget.mjs   | File and function line budgets; 80-120 line functions register in config/function-budget-allowlist.json | check:function-budget / check:finalization | stdout only |
| check-git-hygiene.mjs       | Ensure lib/ is untracked; requires a git checkout                            | npm run check:git-hygiene / CI               | stdout only                              |
| check-import-boundaries.mjs | Layer boundaries for host, runtime and addon                                 | check:finalization                           | stdout only                              |
| check-no-shims.mjs          | No flat compatibility shims or retired dual-entry files; config/facades.json lists registered public facades | check:finalization | stdout only |
| check-parity.mjs            | Contract/catalog/package parity snapshot                                     | npm run test:parity                          | stdout only                              |
| check-python-static.mjs     | Ruff baseline plus pure-logic pyright                                        | npm run check:python-static                  | stdout only                              |
| check-runtime-layout.mjs    | modules.json is the only Python module map; every module resolves            | check:finalization                           | stdout only                              |
| check-structure.mjs         | Entry/file map, module budgets and import cycles                             | npm run check:structure / check:finalization | stdout only                              |
| engine-probe.sh             | Manual engine/HTTP probe; not part of the pytest or npm gate                 | manual                                       | none                                     |
| check-agent-prose.mjs       | Agent-facing prose invariants against capability.lock.json / gateway.json / runtime boundaries (also the single write-authority guard) | npm run lint / check:agent-prose | stdout only |
| check-availability-schema.mjs | Assert the generated availability constants match config/availability.json byte for byte | npm run check:availability / check:finalization | stdout only |
| check-gateway-schema.mjs    | Assert the generated Gateway constants are fresh and not hand-edited | npm run check:gateway-schema / check:finalization | stdout only |
| check-occt.mjs              | Probe the optional OCCT precise-geometry backend (probe only: no install, no network); --check/--json/--help | npm run check:occt | stdout only |
| check-installed.mjs         | Decide whether the plugin installed in a DSH profile is the same code as this checkout (manifest + git blob hashes); manual tool, no npm script | manual | stdout only |
| check-bpy-pitfalls.py       | AST gate for mechanically enforceable Blender Python pitfalls (BPY001-BPY006); **no caller wired today** — see "Removed" note below | none | stdout only |

### Typecheck and development utilities

| Script          | Purpose                                                                                       | Main caller                     | Writes                                |
| --------------- | --------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------- |
| setup-dev.mjs   | One-command dev environment: Python discovery, .venv, requirements, npm deps, --check/--force | npm run setup:dev               | .venv/ and node_modules/ when missing |
| typecheck.mjs   | Reproducible tsc lookup and typecheck entry                                                   | npm run typecheck / typecheck:* | lib/runtime when build is requested   |
| sync_counts.mjs | Refresh catalog counts in display text; --dry reports drift                                   | manual plus single-source test  | docs/AGENTS text (normal mode)        |
| refresh-host-api-baseline.mjs | Write or compare the frozen host-API baseline ({package, version, pathSuffix, pathHash}, no home dir) | manual / docs/DSH-更新适配.md §2.1 | config/host-api-baseline.json (write mode) |
| trace-summary.mjs | Offline aggregator for trace JSONL (recursive, skips blobs/, groups by workspace and session tree) | manual / ops guide §trace | stdout only |

## Checked scripts and type coverage

The following scripts are included in tsconfig.scripts.json and run through npm run typecheck:scripts:

- check-behavior-matrix.mjs
- check-coverage.mjs
- check-structure.mjs

They use // @ts-check and JSDoc at dynamic boundaries. The config starts with strict disabled so the
existing JavaScript can be checked without a mass rewrite; the next tightening step is to enable
strictNullChecks and noImplicitAny file by file. Do not add // @ts-nocheck to make this pass.

Build/test bootstrap scripts intentionally stay out of this config.

## Removed

The following were deleted in the scripts cleanup because they had no callers and no current docs:

- kit_converge.py
- kit_migrate.py
- kit_uniform_api.py
- pyrun.mjs

Keep this list honest: two surviving scripts have no npm caller on purpose — `check-installed.mjs` (manual
profile-vs-checkout comparison) and `check-bpy-pitfalls.py` (AST gate with no wiring yet). Either wire them
into a composed check or move them here; do not leave a third one undocumented.
