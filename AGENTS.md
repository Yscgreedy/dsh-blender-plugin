# AGENTS.md

DSH x Blender plugin (`Yscgreedy/dsh-blender-plugin`).

## 1. Commands (single source)

Commands live in `package.json` (`scripts`); surface counts live in `tests/fixtures/capability.lock.json` and `config/gateway.json`. Run `npm run lint` and `npm run check:structure` after edits.

## Hard invariants

- **Installed means verified**: GUI requires `doctor` `kind=ok`; headless requires `blender_job(action="submit", kind="headless")` + `wait`/`collect`. Never report success otherwise.
- **Verdicts are three-state** (`pass` | `fail` | `degraded`): `degraded` is never a pass; missing ports or skipped checks must return `degraded`, never silent pass.
- **Cross-domain Python calls use kernel ports**: call another domain via `K.dsh_ports` / `call_port("<port>", ...)` instead of `K.dsh_*_api` or cross-domain imports. Keep pure logic modules free of top-level `import bpy`.
- **One write authority**: HTTP routes call `writeGate(path, payload)` from `runtime/http/write-gate.ts` (never import `write-skip.ts` directly; enforced by `npm run check:agent-prose`).
- **GUI first, long work via `blender_job`**: tasks over 1 minute go to `blender_job(action="submit", kind="render"|"headless")`; client timeout is not a failed job.
- **Not covered by default**: landmark/face, OCR, DXF, manifold3d. Optional external tools live under `runtime/ext/` (`npm run check:ext`).
- **Migrate in slices**: one module or boundary per PR, delete replaced code in the same change, write a failing test first, no `.skip` or relaxed assertions.

## Disclosure

- **Commit**: add `AI-Assisted: <assistant> (<model>)` trailer (keep any existing `Co-Authored-By:`).
- **Pull request**: fill the disclosure section in [.github/PULL_REQUEST_TEMPLATE/](.github/PULL_REQUEST_TEMPLATE/).

## References

[README](README.md) · [zh README](docs/zh/README.md) · [CONTRIBUTING](CONTRIBUTING.md) · [zh CONTRIBUTING](docs/zh/CONTRIBUTING.md) · [architecture](docs/architecture.md) · [tests](tests/README.md) · [MIGRATIONS](MIGRATIONS.md) · [test migration](tests/MIGRATION.md) · [modeling skill](skills/blender-modeling/SKILL.md) · [ops guide](docs/操作教程.md) · [config](docs/配置参考.md) · [host queries and historic contract](docs/宿主集成-接口契约-v2.3增补.md#现行接口) · [install prompt](docs/AI-安装提示词.md) · [install speedup](docs/安装与升级-加速方案.md) · [todo audit](docs/待办收益审计-2026-11-30.md) · [post-release 3.x](docs/发布后跟进-3.x.md) · [CHANGELOG](CHANGELOG.md)
