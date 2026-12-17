# `dsh_blender_bridge` 包 —— Blender 侧扩展（本仓附带，唯一受支持版本）

[English](README.md) | 中文

配套 [`dsh-blender-plugin`](../docs/zh/README.md) 的 Blender 内扩展。

> **3.1 起 Blender 侧是 Blender 4.2 Extension 包：zip 只有一个顶层 `dsh_blender_bridge/`，内含
> `blender_manifest.toml`；单文件 `dsh_blender_bridge.py` 不再是安装入口，且已从本仓删除。**
> 旧单文件安装过的用户请先在 Blender 里停用并移除它，再安装 `dsh_blender_bridge.zip`（见
> [`../MIGRATIONS.md`](../MIGRATIONS.md)）。上游 `MCP for Blender`（模块 `blender_mcp`）与
> harveyxiacn `blender_mcp_addon` 同样不再支持。

## 这个包是什么

| 项 | 值 |
|---|---|
| 安装包 / 模块名 | `dsh_blender_bridge.zip`（包根 `dsh_blender_bridge/`，含 `blender_manifest.toml`） / `dsh_blender_bridge` |
| 源码目录 | `extension/dsh_blender_bridge/`（`__init__.py` 为入口，子包 `commands/`、`recorders/`、`assets/`、`integrations/`、`ui/`） |
| 显示名（Blender 插件列表里） | **DSH Blender Bridge** |
| 版本 / 协议 | extension **v3.0.0 / protocol 12**；extension manifest v3.0.0 |
| 标识前缀 | `dshbb_`（注册类 `bpy.types.dshbb_server`、5 个集成开关 `dshbb_use_*`） |
| TCP 端口 | Gateway `127.0.0.1:39877`；addon 主动连接，不监听入站端口 |
| 命令面 | 23 条（16 条常驻 + 7 条集成门控；其中 21 条只读、2 条内部传输；+ `ping` 共 24 条 wire 命令；命令名、参数与返回结构向后不兼容，见 MIGRATIONS） |

## 来源与许可（GPL-3.0-or-later，上游 MIT）

本包是 [ahujasid/blender-mcp](https://github.com/ahujasid/blender-mcp) 的**衍生改名版**（上游 MIT）。
改名只动了**显示名、模块名与标识前缀**，**上游版权与 MIT 许可声明保留**；本包整体按
**GPL-3.0-or-later** 分发（见 extension 根目录的 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE)，以及
`blender_manifest.toml` 的 `license`）。DSH 宿主插件本体仍是 BSD-3-Clause（仓库根 `LICENSE`）。

```
# Code created by Siddharth Ahuja: www.github.com/ahujasid © 2025
```

上游 MIT 许可要求保留上述版权声明 —— **请勿删除**；完整 MIT 文本与 GPL 文本随扩展 zip 分发。

## 构建 zip

仓库已提交 `extension/dsh_blender_bridge.zip`；改源码后重新构建：

```bash
node scripts/build-extension.mjs          # 写 extension/dsh_blender_bridge.zip
node scripts/build-extension.mjs --check  # 在内存中重建并比对现有 zip，不写入文件
```

zip 内只有一个包根 `dsh_blender_bridge/`，含 `blender_manifest.toml`、`LICENSE`、`NOTICE` 与全部 `.py` 模块，不含
`__pycache__` / `.pyc`，并使用固定时间戳保证可复现。构建脚本同时校验 manifest、`gateway_schema.py`
与 `config/gateway.json` 的版本一致，并用 Blender 4.2 的 `--command extension validate` 验证产物。

## 版本策略

`blender_manifest.toml` 的 `version` 与宿主插件 `package.json` 的 `version` 是**两条独立的版本轴**：

| 版本轴 | 当前值 | 何时 bump |
|---|---|---|
| extension manifest 版本（`blender_manifest.toml`） | **3.0.0** | 只有 add-on 自身变了（行为或命令面）才 bump |
| 宿主插件版本（`package.json`、`PLUGIN_VERSION`） | **4.0.0** | 宿主侧任何东西发版（工具、后端、文档） |

插件从 3.1.0 走到 3.3.1，add-on 一直是 2.0.0 / protocol 12 —— manifest 版本不由插件版本推导，也不随插件发版自动变。
只在改 add-on 时 bump，并且要把所有硬编码它的地方一起改：

- `blender_manifest.toml` 的 `version`；
- `config/gateway.json` 的 `addon.version`，再用 `node scripts/gen-gateway-schema.mjs` 重生成 `gateway_schema.py` —— 三处不一致时 `npm run check:extension` 直接失败；
- `tests/unit/js/contract/extension-publish.test.ts` 里 4 处版本断言（`readManifestVersion`、dry-run 回执、mock server 回复、发布回执），以及 `tests/unit/js/contract/addon-pack.test.ts`、`tests/integration/js/package-contract.test.ts` 里的同类 fixture。

分发：本扩展**尚未上架 extensions.blender.org**。唯一受支持的渠道是本仓 GitHub Release 上的 `dsh_blender_bridge.zip` 资产（发布工作流每次构建并校验该 zip；商店上传是 opt-in，首版仍需人工提交）。

## 装法

升级宿主插件 4.0.0 时，请重新安装同一 GitHub Release 的 Bridge 3.0.0 ZIP，然后重启 Blender。
协议仍为 12，原 Bridge 2.0.0 仍可握手，但不会获得新包的修复及命令面。
旧选择/集合推送已移除；改用只读查询或手动 `@` 引用。

1. Blender → `Edit ▸ Preferences ▸ Extensions ▸ Install from Disk...` → 选本目录的 `dsh_blender_bridge.zip`（Blender 扩展包，不是目录、不是单个 `.py`）。
   - 如果列表里有旧单文件扩展（模块 `dsh_blender_bridge` 的 `.py` 版本）、旧 `MCP for Blender` /
     `blender_mcp` / `blender_mcp_addon`：**先取消勾选并卸载/移除**（同一模块名不能同时装两份，两个扩展也会同时向 Gateway 注册）。
2. 勾选启用 **DSH Blender Bridge**。
3. 3D 视图按 `N` → 找到「DSH Blender Bridge」面板 → 连接到本地 Gateway（`127.0.0.1:39877`）。

> Blender 与 Gateway 的启动/连接由用户与宿主管理：模型面没有 launch 工具。先打开 Blender 并启用本扩展，
> 再在面板里 Connect；Gateway 由 DSH 宿主启动。

## 验证

```bash
blender_inspect(command="get_addon_info")     # addon_version 应为 [3, 0, 0]，protocol_version 应为 12
blender_inspect(command="get_activity_state") # state 可能为 idle / human / agent / both
```

装好后模型可通过 `blender_inspect(command="get_selection")` 与 `get_collections` 只读查询当前选中和集合；
编辑模式选顶点/边/面、姿态模式选骨骼、编辑曲线/晶格控制点也会随 `get_selection` 返回（payload 里 `selection.sub`）。

面板结构：活动状态置顶（AI 操作时显示红色警告）+「暂停 AI 操作」按钮；
「环境与角色模型API调用」为父面板，内含「环境生成」（Poly Haven / Sketchfab / Poly Pizza）与
「模型生成」（Hyper3D / Hunyuan3D）两个子面板，默认全部折叠。暂停期间 socket 只放行只读命令。

## 环境变量（旧名仍兼容）

新名优先、旧名回退：`DSHBB_HYPER3D_API_KEY` → 回退 `BLENDERMCP_HYPER3D_API_KEY`，其余同理
（`SKETCHFAB` / `POLYPIZZA` / `HUNYUAN3D_*`）。**你已设的旧变量不会失效**（这只是 key 名兼容，不代表支持旧扩展）。