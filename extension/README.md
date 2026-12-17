# `dsh_blender_bridge` — the Blender-side extension bundled with this repository

The Blender-side add-on for the [`dsh-blender-plugin`](../README.md) host plugin.

**English** | [中文](README.zh.md)

> **Since 3.1 the Blender side is a Blender 4.2 Extension package.** The zip has a single top-level
> `dsh_blender_bridge/` directory containing `blender_manifest.toml`; the legacy single-file
> `dsh_blender_bridge.py` installer is gone. Stop and remove any legacy copy in Blender first, then
> install `dsh_blender_bridge.zip` (see [`../MIGRATIONS.md`](../MIGRATIONS.md)). Upstream
> `MCP for Blender` (module `blender_mcp`) and `blender_mcp_addon` are not supported either.

## What this package is

| Item | Value |
|---|---|
| Package / module | `dsh_blender_bridge.zip` (package root `dsh_blender_bridge/`, with `blender_manifest.toml`) / `dsh_blender_bridge` |
| Source directory | `extension/dsh_blender_bridge/` (`__init__.py` is the entry; subpackages `commands/`, `recorders/`, `assets/`, `integrations/`, `ui/`) |
| Display name | **DSH Blender Bridge** |
| Version / protocol | extension **v3.0.0 / protocol 12** |
| Identifier prefix | `dshbb_` (registered type `bpy.types.dshbb_server`, five `dshbb_use_*` integration switches) |
| Transport | Gateway `127.0.0.1:39877`; the extension dials the Gateway and never listens for inbound connections |
| Command surface | 23 registered commands (16 always-on + 7 integration-gated; 21 read-only + 2 internal transport; 24 wire with `ping`); see MIGRATIONS for the 3.0 -> 3.1 breaking changes |

## Source and license (GPL-3.0-or-later, upstream MIT)

This package is a **renamed derivative** of [ahujasid/blender-mcp](https://github.com/ahujasid/blender-mcp)
(upstream MIT). Only the display name, module name and identifier prefix changed; the upstream copyright
and MIT notice are preserved. The package as a whole is distributed under **GPL-3.0-or-later** (see the
`license` field in `blender_manifest.toml`, [`LICENSE`](LICENSE), and [`NOTICE`](NOTICE)).

```
# Code created by Siddharth Ahuja: www.github.com/ahujasid © 2025
```

The upstream MIT license requires keeping that copyright line. Both the full GPL text
(`extension/LICENSE`) and the upstream MIT notice (`extension/NOTICE`) are copied into the extension
zip at its package root; the DSH host plugin itself remains BSD-3-Clause (root `LICENSE`).

## Build the zip

The repository commits `extension/dsh_blender_bridge.zip`; rebuild it after changing the sources:

```bash
node scripts/build-extension.mjs          # write extension/dsh_blender_bridge.zip
node scripts/build-extension.mjs --check  # compare the zip with a fresh in-memory build without writing it
```

The zip contains one package root (`dsh_blender_bridge/`) with `blender_manifest.toml`, `LICENSE`,
`NOTICE` and every `.py` module; it contains no `__pycache__` / `.pyc` files and uses fixed timestamps
so the bytes are reproducible. The build also checks that the manifest, `gateway_schema.py` and
`config/gateway.json` versions agree.

## Versioning

`blender_manifest.toml` `version` and the host plugin's `package.json` `version` are **two independent
axes**:

| Axis | Current | Bumped when |
|---|---|---|
| Extension manifest version (`blender_manifest.toml`) | **3.0.0** | the add-on itself changes: its behaviour or its command surface |
| Host plugin version (`package.json`, `PLUGIN_VERSION`) | **4.0.0** | anything on the host side ships (tools, backend, docs) |

The plugin went 3.1.0 → 3.3.1 while the add-on stayed at 2.0.0 / protocol 12, so the manifest version is
not derived from the plugin version and never moves just because the plugin released. Bump it only for an
add-on change, and move every place that hard-codes it together:

- `blender_manifest.toml` `version`;
- `config/gateway.json` `addon.version`, then regenerate `gateway_schema.py` with
  `node scripts/gen-gateway-schema.mjs` — `npm run check:extension` fails when the manifest, the
  generated handshake constants and the config disagree;
- the version assertions in `tests/unit/js/contract/extension-publish.test.ts` (`readManifestVersion`, the
  dry-run receipt, the mock server reply and the published receipt), plus the exact-version packaging fixtures
  (`tests/unit/js/contract/addon-pack.test.ts`, `tests/integration/js/package-contract.test.ts`).

Distribution: the extension is **not listed on extensions.blender.org yet**. The only supported channel is
the `dsh_blender_bridge.zip` asset on this repository's GitHub Releases — the release workflow builds and
verifies that zip on every release, while the marketplace upload stays opt-in and the first version would
still be submitted by hand.

## Install

For host 4.0.0, reinstall the Bridge 3.0.0 ZIP from the same GitHub Release and restart Blender.
The wire protocol stays at 12: existing Bridge 2.0.0 can still connect, but reinstallation is
required for the shipped add-on fixes and current command surface. The old selection/collection
push commands are gone; use the read-only queries or manual `@` references instead.

1. In Blender open `Edit ▸ Preferences ▸ Extensions ▸ Install from Disk...` and choose
   `extension/dsh_blender_bridge.zip` (an extension package, not the directory and not a single `.py`).
   - If an older copy is listed — the legacy single-file add-on with the same module name, or
     `MCP for Blender` / `blender_mcp` / `blender_mcp_addon` — disable and remove it first.
2. Enable **DSH Blender Bridge**.
3. In the 3D Viewport press `N` and find the **DSH Blender Bridge** panel, then connect to the local
   Gateway (`127.0.0.1:39877`).

> The user and the host manage Blender and the Gateway lifecycle: the model surface has no launch tool.
> Start Blender, enable this extension, then use the panel's Connect action; the DSH host starts the Gateway.

## Verify

```bash
blender_inspect(command="get_addon_info")     # addon_version should be [3, 0, 0], protocol_version 12
blender_inspect(command="get_activity_state") # idle / human / agent / both
```

The agent can query your current Blender selection and collections via `blender_inspect(command="get_selection")`
and `blender_inspect(command="get_collections")`. Edit-mode vertex/edge/face, pose-mode bone, and
curve/lattice control-point selections are included under `selection.sub`.

The activity panel is pinned on top (a red warning appears while the agent operates) with a
**Pause AI operations** button. The environment/model-generation parent panels
(Poly Haven / Sketchfab / Poly Pizza; Hyper3D / Hunyuan3D) start collapsed. While paused, the socket only
lets read-only commands through.

## Environment variables (legacy names still work)

New names win, old names fall back: `DSHBB_HYPER3D_API_KEY` -> `BLENDERMCP_HYPER3D_API_KEY`, and the
same for `SKETCHFAB` / `POLYPIZZA` / `HUNYUAN3D_*`. Existing legacy variables keep working (key-name
compatibility only; legacy add-ons are still unsupported).
