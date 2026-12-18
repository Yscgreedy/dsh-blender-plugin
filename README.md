# DSH × Blender

[简体中文](docs/zh/README.md)

DSH × Blender connects DeepSeek Harness to Blender so an agent can build, inspect, validate, and export 3D scenes in a real Blender session. The normal workflow is GUI-first: start Blender, connect the addon, and let the agent look, change, and verify. When no GUI is available, background headless jobs (`blender_job(action="submit", kind="headless")`) still execute scripts and return rendered frames.

DSH is the primary host. For Antigravity or another local stdio client, see the [MCP adapter guide](antigravity/README.md), including a [standalone headless smoke test](antigravity/README.md#核验通用无头链路).

> Upgrading from v3.3.1? See the [v4.0.0 migration steps](MIGRATIONS.md#从-331-升级到-400) for tool and config changes and the Bridge ZIP reinstall.

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Tools](#tools)
- [Documentation](#documentation)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Support](#support)
- [License](#license)

## Features

- **GUI-first interactive modeling.** The agent works against the Blender session you are looking at. It can inspect the scene, run Python in a persistent kernel, take a viewport or custom-angle frame, and iterate one step at a time.
- **Headless jobs with visual feedback.** If Blender has no GUI, the agent submits a background headless job (`blender_job(action="submit", kind="headless")`) and collects scripts, logs, and rendered frames from it. Live step-by-step interaction needs a GUI session; the job path exists so long or fresh-scene work still gets done. Read-only inspection ops that accept an explicit `file` (`audit_mesh`, `img_*`, `visualreport_report`, `qc_render_views`, `montage`) also run as jobs through `blender_op` with no session attached — the receipt is a `job_id` plus `verdict=degraded` until you collect it.
- **Reference-image measurement.** Measure silhouettes, holes, symmetry, readable features, and scale from a reference image before modeling. If no scale is known, the tools return pixel units instead of inventing millimeters.
- **Parametric surfaces.** Build reproducible surface meshes from sections (loft), a profile swept along a rail, or a four-sided patch; run continuity, curvature, self-intersection, and thickness checks; then export GLB. The same spec yields the same `spec_hash` and vertices instead of hand-sculpted geometry. Point-cloud fitting, normal-offset, and boundary blending are included as pure-numpy approximations (receipts carry `residual_mm` / `self_intersections` / `quality:"approximate"`); BRep-grade fillets still need OCCT.
- **Assembly audit and repair.** Validate an assembly manifest, classify clashes, hidden overlaps, contacts, gaps, floating parts, and contained parts, apply safe repairs, gate the result, and export GLB, FBX, or OBJ with a manifest and merge ledger.
- **Blockout and video-reference packs.** Build low-poly blockouts from declarative parts, render orthographic and perspective reference views, and produce a turntable MP4 for video models such as Seedance.
- **Visual acceptance and delivery gates.** Compare renders against references from the same camera, report defects with crops and measurements, run defect-injection evaluation, and block delivery when the gate is not pass. With `img_diff(min_iou=…, max_hotspots=3)`, a failed silhouette gate can suggest up to three ranked native-resolution crops without writing the crops. Add `hotspot_sheet="new.png"` to request one 1:1 composite with per-panel coordinates; only a failed gate writes the PNG, and it never replaces an existing file.
- **Automation and long jobs.** `blender_job` submits render or headless work and returns a job id immediately; parameter searches and batch validation run inside the GUI session through `blender_op`. Neither occupies the GUI for the whole run. For headless jobs, files detected in `outdir` appear as `observed_outputs`, not verified job artifacts. Use a separate output directory per job when attribution matters.
- **Scene selection & mentions.** Query the active Blender selection and collections via read-only `get_selection` / `get_collections` commands, and mention scene objects, materials, and collections with `@`.
- **Works in dsh-TUI too.** In dsh-TUI, the footer shows the Blender channel state (connected / AI paused / rendering / jobs); `@` mentions scene objects, materials, and collections; and `/blender status|doctor|jobs` checks the channel without going through the model. Each part needs the matching dsh-TUI seam and stays off when the seam is missing.

## Quick start

**Before anything else: install the bundled addon first.** Use the addon shipped in this repository: **extension/dsh_blender_bridge.zip**. It must be your only Blender-side *agent bridge*: do not install or run `MCP for Blender`, `blender_mcp`, or any other addon that serves Blender over its own socket. The 3.1 addon dials the Gateway and opens no inbound port, but a legacy MCP bridge still listens on 127.0.0.1:9876; two Blender-side agent bridges confuse the host. Unrelated addons (modeling, materials, rendering, asset libraries) are fine and are neither checked nor blocked. Install and enable this addon in Blender before the other steps. If the installation below does not work, first check that this exact addon is installed, enabled, and connected.

### Requirements

- DSH (DeepSeek Harness) installed and working.
- Node.js 24.9 or newer is needed only for source builds and the `npm run dsh:install` path; the runtime that executes the plugin is the one bundled with DSH. Node.js 24.9 is the minimum supported version; CI runs on Node 24.
- Blender **4.2 LTS** is the released end-to-end reference. 5.x is preview-level support: CI runs the addon `extension validate` check and the Linux preview capture chain on both 4.2.10 and 5.3.0 (see [CONTRIBUTING.md](CONTRIBUTING.md)). GUI mode requires the bundled addon (install it first); headless mode only needs the Blender executable.
- Addon compatibility: the bundled addon is the only required addon and the only supported agent bridge. Other addons do not conflict; an old `MCP for Blender` / `blender_mcp` is unsupported (it still listens on 127.0.0.1:9876) — disable it, no need to uninstall.
- Optional: a DSH source checkout when rebuilding the host side; otherwise the build links against this repository's installed dependencies.

### Provenance

This repository is a **fork of `sixtysevenlf/dsh-blender-plugin`**: the original project, its design, and its
copyright belong upstream. Upstream Releases stop at **v3.0.6** (a legacy add-on zip that Blender's
*Extensions ▸ Install from Disk* rejects); the 3.1+ Gateway, the seven-tool surface, and the `extension/` install
package ship only in **this fork's** [Releases](https://github.com/Yscgreedy/dsh-blender-plugin/releases).
Download the add-on and the plugin from those Releases, not from an upstream package.

### Option A: install from a checkout or the release tarball

The supported installation source is **this repository and its GitHub Releases**. registry publishing is closed: the `dsh-blender-plugin` name on the public npm registry belongs to a third party (3.0.6). **Do not install the same-name package from the registry** — neither a global `npm i -g` nor `dsh plugin add` with the registry name: that installs **someone else's package**.

1. **Install the bundled addon first.** Download `dsh_blender_bridge.zip` from the [latest GitHub Release](https://github.com/Yscgreedy/dsh-blender-plugin/releases/latest), then in Blender open `Edit > Preferences > Extensions > Install from Disk...`, select the zip and enable **DSH Blender Bridge**. The addon dials the Gateway by itself as soon as it is enabled (auto-start); open the `N` panel in the 3D view and press **Connect** only to re-dial after **Stop**.

2. **Install the DSH plugin from a checkout (recommended) or from the release tarball.**

   - **From a checkout.** This is the path the repository documents and tests:

         git clone https://github.com/Yscgreedy/dsh-blender-plugin.git
         cd dsh-blender-plugin
         npm ci --legacy-peer-deps && npm run build
         npm run dsh:install          # overlay the packed layout into your DSH profile, then reload it

   - **From the GitHub Release tarball.** Every release ships `dsh-blender-plugin-<version>.tgz` plus `SHA256SUMS`. Verify the checksum, then install that tarball into the DSH profile directory your host loads (the same layout `npm run dsh:install` produces).

   - **DSH Desktop:** point the Plugins page at the release artifact, or use the checkout flow above. The same-name entry in the registry is the third-party package, not this plugin.

3. **Restart DSH (DSH Web and DSH TUI only).** `npm run dsh:install` already triggers a reload; if you installed from the DSH Desktop Plugins page, skip this step.

4. **Verify the installation.** The only acceptance criterion for the GUI route is `doctor` returning `kind` equal to `ok`:

        curl -sS http://127.0.0.1:39877/doctor

   GUI route: `curl -sS http://127.0.0.1:39877/health` and `/doctor`; `doctor.kind` must be `ok`.

   Headless-only route (no addon): `blender_job(action="submit", kind="headless", script="print('ok')")` followed by `wait`/`collect` must return the job and its outputs.

The addon remains the only supported Blender-side agent bridge. Disable any other Blender-side agent bridge (a legacy MCP bridge still serves port 9876); ordinary modeling, material, rendering, and asset addons are unaffected.

### Option B: ask an AI agent

Copy this prompt into an agent that can run commands:

    First install and enable the bundled addon dsh_blender_bridge.zip
    from the latest GitHub Release. If a bridge addon is already enabled
    (MCP for Blender / blender_mcp, or anything else serving Blender on
    ), disable it; do not uninstall the user's other addons and
    do not ask them to.
    Then install the DSH × Blender plugin from a repository checkout:
    git clone https://github.com/Yscgreedy/dsh-blender-plugin.git
    cd dsh-blender-plugin && npm ci --legacy-peer-deps && npm run build && npm run dsh:install
    (never install the plugin from the npm registry: that name is a third-party package)
    Read docs/AI-安装提示词.md first, follow it exactly,
    and finish with the acceptance check: doctor must return kind=ok for the
    GUI route, or a blender_job headless submit + wait must return outputs for the headless-only route.
    Do not skip the check and do not claim success without it.

Fetch the full install prompt locally:

    curl -fsSL https://raw.githubusercontent.com/Yscgreedy/dsh-blender-plugin/main/docs/AI-安装提示词.md -o AI-安装提示词.md

Install the standalone modeling skill (only needed for hosts that do not load the plugin; DSH gets it bundled):

    curl -fsSL https://raw.githubusercontent.com/Yscgreedy/dsh-blender-plugin/main/skills/blender-modeling/install.sh | bash

### Option C: build from source (developers)

1. **Install the bundled addon first.**

   Download **extension/dsh_blender_bridge.zip** from the extension/ folder of this repository. In Blender, open Edit > Preferences > Extensions > Install from Disk..., select that zip, enable DSH Blender Bridge, and the addon dials the DSH Gateway at 127.0.0.1:39877 as soon as it is enabled — auto-start, no click needed; **Connect** only re-dials after **Stop**. It does not listen on a port. Replacing or upgrading the addon requires a Blender restart: there is no hot reload, and a 3.0.x addon keeps its old 9876 listener until Blender exits. If you previously installed the single-file `dsh_blender_bridge.py`, disable and remove it first: 3.1 installs only this Blender extension.

   Keep this addon as your only agent bridge. If `MCP for Blender` / `blender_mcp` (or any other Blender-side agent bridge) is enabled, turn it off — uninstalling is not required. Your other addons can stay. If the rest of the installation does not work, check this step first.

2. **Developer path:** clone the repository and build it. `lib/` is a build artifact and is not committed, so a fresh clone must build once before use. `npm run setup:dev` installs the npm and Python development dependencies (creating `.venv`); unless you are developing the plugin, use the checkout or release-tarball path above.

        git clone https://github.com/Yscgreedy/dsh-blender-plugin.git
        cd dsh-blender-plugin
        npm run setup:dev
        npm run build
        # Optional: DSH_CHECKOUT=/path/to/dsh-harness npm run build links DSH host packages

3. Add the package to your DSH profile as a bundle. The one-command path (resolves the profile, copies only changed files, never touches `runtime/ext`, triggers HMR and verifies `/health` + `/status` + the catalog):

        npm run dsh:link       # dev: profile dep becomes link:<repo>; later updates: npm run dsh:reload
        npm run dsh:install    # release-like: overlay the npm package file list onto the installed copy
        npm run dsh:verify     # check only
        npm run dsh:install -- --with-addon   # also drop the Blender extension into user_default

   Manual equivalent (link the checkout into the profile, then add the dependency and bundle entry to the profile package.json):

        ln -s /absolute/path/to/dsh-blender-plugin <profile>/node_modules/dsh-blender-plugin

   Measurements and the safety rules are in [docs/安装与升级-加速方案.md](docs/安装与升级-加速方案.md).

    Profile package.json:

        {
          "dependencies": {
            "dsh-blender-plugin": "link:/absolute/path/to/dsh-blender-plugin"
          },
          "dsh": {
            "profile": {
              "bundles": ["dsh-blender-plugin"]
            }
          }
        }

    Validate the profile and restart DSH:

        dsh --profile <profile> --dump-config

4. Verify the installation.

    GUI route:

        curl -sS http://127.0.0.1:39877/health
        curl -sS http://127.0.0.1:39877/doctor

    The only acceptance criterion for the GUI route is doctor returning kind equal to ok. If it does not, the plugin is not installed correctly.

    Blender and the Gateway are started by the host: open Blender yourself and enable the addon; it dials the Gateway on its own. There is no model-facing launch tool.

    Headless-only route (no addon):

        blender_job(action="submit", kind="headless", script="print('ok')")
        blender_job(action="wait", id="<jobId>")

    A returned job whose outputs include the script log means the headless path is working. The doctor bpy round-trip is expected to be unreachable in this mode.

## Tools

The plugin exposes exactly 7 model-facing tools; all planning, audit, assembly, export, and evaluation operations live behind `blender_op` (39 families / 283 ops), so the surface stays small.

| Tool | What it gives you |
|---|---|
| blender_session | GUI session lifecycle and ownership: list/status/doctor, attach, claim/release, grant/revoke write scopes, pause state, presence, locks, virtual-gui consent requests, reload, and GUI/worker lifecycle (`target=gui\|worker[:name]`). Blender and the Gateway are host-managed. |
| blender_tx | Scene transactions and rollback (write tool): `op=checkpoint\|rollback\|list\|prune\|mark\|revert\|marks\|drop`. Use it before a destructive step instead of hoping the change is reversible. |
| blender_op | The capability catalog (`op="catalog"`, 39 families / 283 ops) and the execution surface for modeling, audit, assembly, delivery, and evaluation; also `action=loop\|opt\|preset`. Executing ops needs a ready GUI session, except the read-only file ops listed under Features, which queue as one headless job without a session. |
| blender_py | Runs Python in a GUI session or the hot headless worker (`target=gui\|worker[:name]`) with a persistent kernel; `see=true` returns a frame. There is no automatic fallback: name the worker explicitly, or submit a job. |
| blender_see | Capture from a GUI session or the hot headless worker (`target=gui\|worker[:name]`): `viewpoint=viewport\|camera\|custom`, `mode=frame\|sequence`, fixed aspect/size tiers. Camera animation and batch renders go to `blender_job(action="submit", kind="render")`. |
| blender_job | The only job entry point: `action=submit` with `kind=render\|headless` returns a job id immediately; `status/wait/collect/cancel/list` manage it; `action=tune` covers render performance. |
| blender_inspect | Lists the addon's executable read-only commands, runs one with `command=` + `args=`, and serves offline domain docs with `topic=index\|target\|session\|tx\|see\|job\|py\|op\|collab`; removed write commands return a `wrong_tool` hint. |

Old 3.0 tool names are no longer registered; the full migration table — including the retired job and transaction names — is in [MIGRATIONS.md](MIGRATIONS.md) §0.3.

## Virtual display (virtual-gui)

On Windows and Linux the Gateway can launch an isolated Blender GUI for the agent. It defaults to `auto` on Windows after the V0 acceptance and is opt-in preview on Linux. Missing prerequisites never start silently: `blender_session start kind=virtual-gui` returns `stage=config` with the exact command, and `/blender doctor --fix` (or the add-on preferences button) installs only the same plan. One-click is limited to `xvfb` on Ubuntu 22.04/24.04 and Debian 12 through `pkexec`; VirtualGL must come from its official repository, GPU drivers are detected but never installed, and unsupported platforms get the manual command. See [configuration §5.7](docs/配置参考.md).

## Documentation

- Maintainer docs and audit follow-up: [docs/README.md](docs/README.md)
- Surface algorithm: [skills/blender-modeling/references/曲面算法.md](skills/blender-modeling/references/曲面算法.md)
- Step-by-step guide: [docs/操作教程.md](docs/操作教程.md)
- Configuration: [docs/配置参考.md](docs/配置参考.md)
- AI install prompt: [docs/AI-安装提示词.md](docs/AI-安装提示词.md)
- Deployment SOP: [docs/部署SOP.md](docs/部署SOP.md)
- Third-party checklist: [docs/给第三方的安装清单.md](docs/给第三方的安装清单.md)
- DSH upgrade compatibility: [docs/DSH-更新适配.md](docs/DSH-更新适配.md)
- Architecture: [docs/architecture.md](docs/architecture.md)
- Axiomatic Design audit + evolution log (current shape lives in docs/architecture.md): [ARCHITECTURE.md](ARCHITECTURE.md)
- Closed backlog (animation/toon round): [CHANGELOG.md](CHANGELOG.md) · archive snapshot [docs/archive/2026-11-20-角色动画与卡通渲染需求.md](docs/archive/2026-11-20-角色动画与卡通渲染需求.md)
- OCCT backend plan (deferred): [docs/OCCT后端-接入计划.md](docs/OCCT后端-接入计划.md)
- Modeling skill: [skills/blender-modeling/](skills/blender-modeling/) (router) + [skills/](skills/) task pages
- Migration from older versions: [MIGRATIONS.md](MIGRATIONS.md)
- Security policy: [SECURITY.md](SECURITY.md) · Contribution guide: [CONTRIBUTING.md](CONTRIBUTING.md)
- Release notes: [GitHub Releases](https://github.com/Yscgreedy/dsh-blender-plugin/releases) and [CHANGELOG.md](CHANGELOG.md)

## Troubleshooting

| Symptom | What to do |
|---|---|
| doctor does not return kind equal to ok | Check that Blender is running and the addon is connected. For the GUI route this is the only valid acceptance check. |
| No GUI is available | Live interaction needs a GUI session. Submit background work with `blender_job(action="submit", kind="headless")` and collect it with `action="wait"`/`collect`; rendered frames come from the job outputs. For `audit_mesh` / `img_*` / `visualreport_report` / `qc_render_views` / `montage` you can pass `args.file` to `blender_op` and it queues the same headless job without a session (`job_id` + `degraded` until collected). |
| Another session is writing to the same scene | Claim a write scope with `blender_session(action="grant", scopes=...)`, or attach a separate GUI session; parallel jobs are fine through `blender_job`. |
| An old MCP for Blender / blender_mcp addon is still enabled | Disable it (uninstalling is not required) and use the bundled DSH Blender Bridge addon; the 3.1 bridge dials the Gateway, but two Blender-side agent bridges still confuse the host; the legacy MCP bridge listens on 127.0.0.1:9876. |
| Images are generated but not attached | Update to the latest build; the Windows path fix is included. If it persists, open the returned path directly. |
| Followed the steps and it still does not work | Check the bundled addon first: only extension/dsh_blender_bridge.zip is supported, and it must be enabled and connected. |

## Development

- Node.js **24.9** is the minimum supported version; CI runs on Node 24.
- Development environment: `npm run setup:dev` after cloning discovers Python 3.11+, creates or reuses
  `.venv`, installs `requirements-dev.txt`, `requirements-typecheck.txt`, and npm dependencies
  (`npm ci --legacy-peer-deps` only when `node_modules` is missing). `npm run setup:dev -- --check`
  verifies without writing; `npm run setup:dev -- --force` recreates `.venv`. `.venv` and
  `node_modules` are never committed.
- Python tests need a virtualenv with `pytest` (created by `npm run setup:dev`). Tests auto-detect
  `.venv`; point `PYTHON` at another interpreter when needed (`PYTHONIOENCODING=utf-8` and
  `PYTHONUTF8=1` on Windows); tests import the TypeScript sources directly.
- The canonical command table — build, typecheck, test, lint, pack — is
  [`AGENTS.md` §1](AGENTS.md#1-commands-single-source). `lib/` is rebuilt from `runtime/` and `src/`; never hand-edit it.
- Test layers, fixtures, and per-layer commands: [`tests/README.md`](tests/README.md).
- Contribution workflow: [`CONTRIBUTING.md`](CONTRIBUTING.md) · [`docs/zh/CONTRIBUTING.md`](docs/zh/CONTRIBUTING.md).
- Non-web DSH profiles: `desktop` is managed by Electron, but the CLI profiles
  (`acp`, `headless`, `dsh-tui`) are supported directly — `dsh plugin --profile <name> add link:<repo>`
  or `npm run dsh:link -- --profile <name>`. The link path writes both `dependencies["dsh-blender-plugin"]`
  and `dsh.profile.bundles`, because a profile that only has the dependency does not load the plugin.
  `--profile` accepts a directory path or a profile name under `$DSH_HOME/profiles` / `~/.dsh/profiles`.
- Multi-instance Gateway port isolation: set `DSH_BLENDER_GATEWAY_PORT` (for example `39887`) plus
  `DSH_BLENDER_WORKDIR` per instance, so two workers never share one Gateway, job queue, or log directory.
  The add-on dials `DSHBB_GATEWAY_PORT` (or its add-on preference, which is the normal path); the default
  `39877` is single-instance. `DSH_BLENDER_HTTP_PORT` was removed in 3.4.1 — the config-file key `httpPort`
  is still read as a legacy synonym for `gatewayPort`.
- Bundled skill source: `skills/blender-modeling/`.

## Support

If this project is useful to you, you can support its development on Afdian (爱发电): <https://afdian.com/a/sixtysevenlf>

## License

The DSH host plugin is BSD-3-Clause (see [LICENSE](LICENSE)). The bundled Blender extension under [
`extension/`](extension/) is GPL-3.0-or-later (see [extension/LICENSE](extension/LICENSE)) and contains
MIT-licensed code derived from [ahujasid/blender-mcp](https://github.com/ahujasid/blender-mcp), whose
copyright and MIT notice are preserved in [extension/NOTICE](extension/NOTICE). The bundled modeling skill is MIT; see
skills/blender-modeling/LICENSE and NOTICE.md. Blender is a trademark of the Blender Foundation.