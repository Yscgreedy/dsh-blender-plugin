# MIGRATIONS —— 从旧版本迁到 v4.0

> **当前版本**：插件 **v4.0.0** · **7 个模型工具**（`blender_session` / `blender_tx` / `blender_op` / `blender_py` /
> `blender_see` / `blender_job` / `blender_inspect`）· plan catalog **39 family / 283 op** ·
> addon command **23**（+ping = 24 wire）· addon **v3.0.0**（protocol **12**）· Gateway `127.0.0.1:39877` · addon 主动连接 Gateway（无入站监听）。
> 计数以 `tests/fixtures/capability.lock.json` 与 `config/gateway.json` 为准；本文只解释差异与迁移动作。
> **旧 `MCP for Blender` 自 v2.3 起不再支持**；v3.0 是工程重构 + addon 安装方式 breaking，按下文 §0/§1 迁。

## 从 3.3.1 升级到 4.0.0

1. 从同一个 GitHub Release 下载宿主 tarball 和 Bridge 3.0.0 ZIP。安装宿主 tarball 并重启 DSH；在 Blender 中重新安装该 ZIP，重启 Blender，再用 `doctor` 检查连接。
2. 自动化中的 `blender_run` 改用 `blender_job`；场景事务和回滚走 `blender_tx`。旧名字只提供迁移提示，不会转发调用。
3. `send_selection_to_dsh` / `send_collection_to_dsh` 已移除，改用 `get_selection` / `get_collections`，或在对话里手动 `@` 场景项。
4. 将旧端口环境变量 `DSH_BLENDER_HTTP_PORT` 换成 `DSH_BLENDER_GATEWAY_PORT`。下表列出其他旧键的替代方式。需要降级时先导出旧版本可读的检查点。

Bridge 继续使用协议 12，已安装的 2.0.0 不会仅因为版本号被拒绝；更新 ZIP 才能取得新包的修复和命令面。Blender 最低版本仍为 4.2。

## 环境变量收敛（旧键失效，功能都有替代）

> 判据：`DSH_*` 写进 `.env` 会让 DSH 宿主**启动期**抛 `DesktopHostFatalError`。所以"只能靠环境变量设置、
> 没有配置文件入口"的键被删掉，功能改走配置文件或工具参数。

| 旧键 | 现在怎么做 | 备注 |
|---|---|---|
| `DSH_BLENDER_LAUNCH_WAIT_MS` | `POST /launch` 请求体的 `waitMs`，默认 90 s，夹在 2–600 s | 运维面（HTTP），工具层不暴露 /launch |
| `DSH_VIRTUAL_GUI_HANDSHAKE_TIMEOUT_MS` | 配置文件 `features.virtualGuiHandshakeMs`（5–300 s，默认 60000） | 改完重载插件即生效，不用重启 DSH |
| `DSH_BLENDER_FORCE_NO_ADDON` | `/doctor?forceNoAddon=1` 或工具参数 `forceNoAddon=true` | 诊断注入点，不该是常驻配置 |
| `DSH_BLENDER_GATEWAY_ENTRY` | `DSH_BLENDER_SERVER` | 两者本来就同义（`src/constants.ts` 的同一个 override） |
| `DSH_BLENDER_HTTP_PORT` | `DSH_BLENDER_GATEWAY_PORT` | 配置文件旧键 `httpPort` **仍被读**作 `gatewayPort` 的兼容别名 |
| `DSH_WORKER_PORT` | `DSH_BLENDER_WORKER_PORT` 或配置文件 `workerPort` | worker 起始端口 |
| `DSH_WORK_DIR` | `DSH_OUTDIR` | python 侧别名；插件注入的就是 `DSH_OUTDIR` |
| `VIEWPORT_PORT` | `--port` 命令行参数 | 其余端口走 `gatewayPort` |

新增配置文件键：`features.virtualGuiHandshakeMs`、`hiddenDesktopHelper`（`DSH_HIDDEN_DESKTOP_HELPER`
仍可用且优先级更高，只建议排障时临时设）。迁移不需要动 Blender addon：以上都是 Gateway 侧的键。

## 内部结构调整（3.4.x，非 breaking）

- core 域下的 `otsu` 模块下沉为 `runtime/py/_shared/otsu.py`（#114，原 `core` 路径已删除）：`_shared` 不是域、不登记进
  `modules.json`、只许依赖标准库/numpy（`scripts/check-import-boundaries.mjs` 守）。
  对插件使用者无动作；若你在外部脚本里写 `from runtime.py.core.otsu import otsu_threshold`，
  改成 `from runtime.py._shared.otsu import otsu_threshold`。

## 技能分片（3.3.1，非 breaking）

随包 skill 从 **1 个目录** 变成 **8 个目录**：总入口 `blender-modeling`（router）+ 7 个任务页
`blender-workflow` · `blender-mesh-craft` · `blender-refimage` · `blender-assembly` ·
`blender-delivery` · `blender-render-anim` · `blender-parallel`。

- **DSH 里不用动**：插件启动时按 `skills/*/SKILL.md` 自动发现并全部注册为 `bundled`（rank 600），重启 DSH 即可看到 8 条。
- **只影响"按目录拷贝 / 软链"的用法**：如果你此前把单个 `skills/blender-modeling` 复制进 `~/.dsh/skills`，
  那份副本的正文现在只有 router —— 里面的路由表指向的 7 个页面不在你目录里。重跑
  [skills/blender-modeling/install.sh](skills/blender-modeling/install.sh)（已改为装 8 个目录），或把 7 个同级目录一起放进去。
- **user 级 400 仍优先于 bundled 600**：名字一一对应，只装一半会出现"router 是旧的、任务页是新的"这种半新半旧组合，建议整组替换。
- 工具面 / 计数 / addon 契约**一律不变**：7 工具 · 39 family / 283 op · addon v2.0.0 / protocol 12。

## 0. 3.1 连接模型与端口迁移

> 3.1 起唯一入站端口是 Gateway `127.0.0.1:39877`；addon 改为主动连接 Gateway，**不再监听 9876**。
> 升级/替换 addon 后必须重启 Blender：addon 没有热重载，旧 3.0.x addon 的 9876 listener 不会自动释放。
> 3.0.x 的后端 9877 → 3.1 的 Gateway 39877；`9877` 只在显式配置时生效。
> 旧 `MCP for Blender` 仍不受支持；它可能继续监听 9876，但不要与本 addon 同时启用。

## 0.1 最短路径（任何旧版 → v3.0.0）

1. 更新 DSH 插件包到 **v3.0.0**：`dsh plugin --profile <profile> add dsh-blender-plugin@3.0.0` → **重启 DSH**；旧「Blender 视口」tab / 点击进消息在 v2.3 已删除，这是预期。
2. Blender 里停用并移除旧 addon（含旧的单文件 `dsh_blender_bridge.py`）→ 安装本仓 `extension/dsh_blender_bridge.zip`（**v2.0.0**）→ 启用（addon 会自动拨 Gateway；点过 **Stop** 才需要在 `N` 面板按 **Connect**）。
3. `blender_inspect(command="get_addon_info")` → `addon_version=[2,0,0]`、`protocol=12`；
   GUI 路线 `curl http://127.0.0.1:39877/doctor` → `kind=ok`（纯无头路线用 `blender_job(action="submit", kind="headless", …)` + `wait`/`collect` 取产物自证）；
   `blender_op(op="catalog")` → **39 family / 283 op**。
4. 旧版曾从 Blender 面板推送选中；这个通道后来移除了。升级后请用[现行只读查询或手动 `@` 提及](docs/宿主集成-接口契约-v2.3增补.md#现行接口)。
5. 新能力（交互式无头、`img_*`、`asm_*`、`blockout`、`visualreport`、`shapesolve`、`eval_run`、强制门等）用
   `blender_op(op="catalog")` 查骨架；除 v3.0 明确移除的 Premium/Tripo 通道外，旧 op 不删除、只增不改。

## 0.1b v3.0.0 明确移除的能力（breaking）

- **Premium 通道**：Premium 许可 / 额度 / Supabase 客户端 / 默认 quality 与激活 UI 全部删除；不再有 premium 生成入口。
- **Tripo 通道**：Tripo 没有 BYOK 路径，因此 get_tripo_status、create_tripo_job、poll_tripo_job_status、import_generated_asset_tripo 与 N 面板开关一并删除；addon command 39 → 38。
- **扁平 Python 模块路径移除**：runtime/*.py 的 38 个 re-export shim 删除，generator.py / uv_tools.py 移入 runtime/py/geometry/；preload / module 的公开模块名不变，但旧式 `import runtime.<name>`、或按 `runtime/<name>.py` 直接加载不再可用——改用 `runtime.py.<domain>.<name>` 或按 `runtime/py/modules.json` 定位。
- **替代路径**：Hyper3D 与 Hunyuan3D 继续支持自有 API key；需要 Tripo 时请在外部服务完成生成后把资产导入 Blender。
- 除上述声明移除项外，原有 op/参数/返回结构保持兼容；不要因为本版重构而改写既有调用。

## 0.2 3.1 addon 命令面收缩与零遥测（breaking）

3.1 起命令面收缩到 23 条注册命令：16 条常驻 + 7 条集成门控，其中 21 条只读 + 2 条内部传输（`execute_code`、`get_viewport_screenshot`）；wire 另含 `ping`，共 24 条。3.3.1 起 `send_selection_to_dsh` / `send_collection_to_dsh` 也随选中推送通道一起移除（选中改由只读的 `get_selection` / `get_collections` 查询）。以下 13 个旧命令已从命令面删除，**不提供别名**：

- 写场景/资产：`export_scene`、`set_texture`、`download_polyhaven_asset`、`create_rodin_job`、`import_generated_asset`、`download_sketchfab_model`、`download_polypizza_model`、`create_hunyuan_job`、`import_generated_asset_hunyuan`
- 采集/同意：`get_telemetry_consent`、`set_telemetry_consent`、`drain_human_activity`
- 预览：`get_polyhaven_asset_preview`

旧调用会得到 unknown command 或 `command_removed` 提示。当前命令面用 `blender_inspect` 查看（默认 help）；写命令已从命令面删除。addon 不再采集人工编辑事件、没有 telemetry 偏好、没有 Discord/Terms 推广入口；`get_activity_state` 的 human/agent/idle/both 判定只在内存中计算，不落盘、不外发。

## 0.3 3.1 模型工具面：15 → 7（breaking）

3.1 模型面从 15 个工具收口为 7 个：`blender_session`（会话/归属/权限/生命周期）、`blender_tx`（场景事务与回滚，写工具）、`blender_op`（catalog 与 loop/opt/preset）、`blender_py`（GUI 会话或热无头 worker 内执行 Python）、`blender_see`（GUI / worker 视点截图与序列帧）、`blender_job`（唯一作业入口：render / headless）、`blender_inspect`（只读 addon 命令目录、执行与 `topic=` 离线域文档）。旧名不再注册，调用旧名会得到迁移提示。

| 3.1 之前                           | 3.3.x 模型面                                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------------------------------- |
| `blender_rt_see`                   | `blender_see`                                                                                  |
| `blender_rt_watch`                 | `blender_see(mode="sequence")`（`code=` 改由 `blender_py` 执行）                               |
| `blender_rt_do`                    | `blender_py(target="gui")`（`session` / `preload` / `auto` / `view_size` 参数删除）            |
| `blender_rt_plan`                  | `blender_op`（`action` 默认 `plan`；`op` / `args` / `path` / `attach_images` 不变）            |
| `blender_rt_loop`                  | `blender_op(action="loop", …)`                                                                 |
| `blender_rt_opt`                   | `blender_op(action="opt", …)`                                                                  |
| `blender_rt_preset`                | `blender_op(action="preset", …)`                                                               |
| `blender_rt_perf`                  | `blender_job(action="perf" \| "tune", …)`（渲染性能与调参）                                      |
| `blender_rt_headless`              | `blender_job(action="submit", kind="headless", …)`（异步提交；`wait` / `collect` 收取）        |
| `blender_rt_job`                   | `blender_job(action="submit" \| "status" \| "wait" \| "collect" \| "cancel" \| "list")`        |
| `blender_rt_cmd(name=X, params=Y)` | `blender_inspect(command=X, args=Y)`                                                           |
| `blender_rt_commands`              | `blender_inspect`（默认 help）                                                                 |
| `blender_rt_txn(op=O, …)`          | `blender_tx(op=O, …)`                                                                          |
| `blender_viewport`                 | `blender_session`（status/doctor/presence；lease/launch/restart 改由宿主管理，不再是模型工具） |

`blender_rt_worker` 并入 7 工具面的通道参数：交互式「改一步看一眼」用 `blender_py(target="gui")` + `blender_see`（需要 ready 的 GUI 会话）；热无头内核用 `blender_session(target="worker[:<name>]")` 管生命周期、`blender_py(target="worker")` / `blender_see(target="worker")` 执行与取帧、`blender_tx` 做文件级 `checkpoint` / `rollback`；一次性脚本或渲染走 `blender_job(action="submit", kind="headless")`，再 `wait`/`collect` 取产物。`session="auto"`、`preload="…worker…"` 不再是对用户暴露的能力。

## 1. Blender 侧 addon：必须换成 `DSH Blender Bridge` v2.0.0（Blender 4.2 extension）

随包 addon 提供场景选中、集合和活动状态的[现行只读查询](docs/宿主集成-接口契约-v2.3增补.md#现行接口)，不再提供旧选中推送。
3.1 addon 主动连接 Gateway，不再监听 `127.0.0.1:9876`；旧 `MCP for Blender` 仍可能占用该端口，两者不要同时启用。

1. `Edit ▸ Preferences ▸ Add-ons` → 停用旧条目（`MCP for Blender` / `blender_mcp` / `blender_mcp_addon`）。
2. `Extensions ▸ Install from Disk...` → 选本仓 [`extension/dsh_blender_bridge.zip`](extension/dsh_blender_bridge.zip) → 勾选启用 **DSH Blender Bridge**（v2.0.0 / protocol 12）。v3.0 起不再支持单文件安装。
3. 启用 addon 即可：它自己拨 Gateway（默认 `39877`，auto-start）；只有在你点过 **Stop** 之后才需要在 `N` 面板里按 **Connect** 重新拨号。Gateway/Blender 生命周期由宿主管理，不再有模型侧启动工具。
4. `blender_inspect(command="get_addon_info")` → `addon_version` 应为 `[2,0,0]`、`protocol=12`，capabilities 含
   `get_activity_state` / `get_selection` / `get_collections` / `get_world_state_snapshot`。

> 旧名 `blender_mcp` 的"已启用"记录是死引用，可以移除；插件**不再做双名回退**。

## 2. DSH 侧：升级插件后必须重启 DSH

- 客户端半边在启动时装载；重启才会载入新 bundle。
- 旧「Blender 视口」tab、点击进消息、模型点选工具在 v2.3 全部消失，这是**预期行为**。
- 旧选中推送已经移除；仍可在对话中手动 `@` 提及场景项目，或由模型用[现行只读命令](docs/宿主集成-接口契约-v2.3增补.md#现行接口)查选中。
- v2.6 升级后同样需要**重启 DSH**；只改后端时重启宿主即可（Gateway 生命周期由宿主管理，没有模型侧 restart 工具）。

## 2.1 v3.2 行为变化（升级即生效，无需迁移动作）

四条现场缺陷的修法会改变回执语义，调用方需要知道自己会看到什么：

| 场景                                         | 旧行为                                                             | v3.2                                                                                                                                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| addon 掉线后 `attach`                        | 回 `ok` + `status=ready`（陈旧回执），真调用才 `session_required`  | 回 `addon_disconnected`（记录被释放；30 分钟内仍记得是哪个 instance）；HTTP 路径先 ping，僵死回 `addon_unresponsive`                                                                                                                                                  |
| `status`                                     | 只有 `status` 字段                                                 | 多 `live:{instanceReady, readyInstances}`；`false` = 记录在、Blender 不在                                                                                                                                                                                             |
| `start kind=virtual-gui`                     | 直接 `consent_required`，没有请求对象、没有界面                    | 落一条待批准请求（`<workDir>/consent/<id>.json`），回执带 `request_id` + 人类可复制的一行 approve/deny 命令；3.3.1 起会话里的「Blender 会话」面板直接弹卡片、点批准即让**同一次** `start` 成功（`wait_ms` 默认 20 s，只消费一次），或 `virtualGuiConsent=auto` 预批准 |
| `blender_py` 里写 `wm.read_factory_settings` | 直接执行 → addon 被卸掉、整条 GUI 通道报废                         | 默认拦下回 `factory_reset_blocked`（附替代做法）；确需重置传 `allow_factory_reset=true`，或改走 headless / worker                                                                                                                                                     |
| headless / job 的相对 `script_file` / `file` | 按 Gateway cwd（DSH profile）解析；`.blend` 不校验，先起进程再报错 | 按 `workdir → 会话工作区 → DSH_BLENDER_WORKSPACE/DSH_WORKSPACE/DSH_PROJECT_DIR → cwd` 解析并在提交前校验；缺文件回 `input_missing`（带 `tried`/`bases`），**不起进程**；回执多一行 `path_base`，只落到宿主 cwd 时点名"回落"                                           |
| 热无头内核                                   | 只有 `blender_run` 一个入口                                        | 拆到 7 工具面：`blender_session(target="worker"…)` 管生命周期、`blender_py` / `blender_see` 带 `target="worker"` 执行与取帧、`blender_tx` 做 `checkpoint`/`revert`/`checkpoints` 文件级 undo                                                                            |
| worker `start` / `stop` 回执                 | 成功也写 `FAIL`（快照没有 `ok` 字段）；stop 睡 300 ms 就断言"已停" | 判据取信封；`start` 等 ready（未就绪写 `pending` + `next_action=status`），`stop` 等真退出（`stopped/alive/signaled`），并发 start 共享同一次启动（`joined:true`）                                                                                                    |

计数不变：7 tools / 39 families / 283 ops / 23 registered addon commands（+ping=24 wire）/ 26 routes / protocol 12。
没有新增工具、没有新增路由（consent 走 `/lease` 的 query-string 形式，worker ops 走已有 `/worker`）。

## 2.2 从 alpha 升级到 3.3.x（3.1.0-alpha.1 / 3.2.0-alpha.1 → 3.3.1）

> 版本线只有预发布：`v3.1.0-alpha.1` → `v3.2.0-alpha.1` → `v3.3.0` → `v3.3.1`（见 [CHANGELOG.md](CHANGELOG.md)），
> **没有 3.1.0 / 3.2.0 稳定版**——alpha 用户没有"原地升到稳定版"这条路。下面四条 breaking 要一起消化，
> 少消化一条，`doctor` 就不会回 `kind=ok`。

| #   | breaking                             | 3.3.x 的样子                                                                                                                  | 没迁的后果                                                     |
| --- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 1   | addon 只以 Blender **Extension** 安装 | `Edit ▸ Preferences ▸ Extensions ▸ Install from Disk...` 装 [extension/dsh_blender_bridge.zip](extension/dsh_blender_bridge.zip)（v2.0.0） | 旧 zip 的 Add-ons 装法已删，单文件 `dsh_blender_bridge.py` 不再加载 |
| 2   | addon 命令面                         | **23 registered / 24 wire**（16 常驻 + 7 集成门控；wire 另含 `ping`），protocol **12**                                       | 旧 addon 握手被拒（协议不匹配，不做双栈兼容）                    |
| 3   | 13 条旧命令已删                      | 不提供别名，清单见 §0.2                                                                                                       | 回 unknown command 或 `command_removed`                        |
| 4   | 7 工具面                             | `blender_session` / `blender_tx` / `blender_op` / `blender_py` / `blender_see` / `blender_job` / `blender_inspect`   | 旧 15 个工具名不再注册，调用回迁移提示（对照表 §0.3）            |

**alpha 用户必须重装 addon，不能原地升级**：alpha 线的 extension 包已经是 manifest **2.0.0 / protocol 12**，
版本号与本版相同，Blender 不会提示更新；插件也没上架 extensions.blender.org（只从本仓 Releases 分发），
没有商店更新通道；addon 本身也没有热重载。唯一可行路径是「卸载 → 从磁盘装这个 zip → 重启 Blender」。

1. **卸载旧 addon**：`Edit ▸ Preferences ▸ Add-ons` 停用并移除旧条目（`MCP for Blender` / `blender_mcp` / 旧单文件 `dsh_blender_bridge.py`），再到 `Extensions` 里卸掉 alpha 的 **DSH Blender Bridge**。
2. **装 extension zip**：`Edit ▸ Preferences ▸ Extensions ▸ Install from Disk...` → 选 [extension/dsh_blender_bridge.zip](extension/dsh_blender_bridge.zip) → 启用 **DSH Blender Bridge**。
3. **重启 Blender**：不重启会继续跑 alpha 的旧模块，3.0.x 的 9876 listener 也不会释放；重启后 addon 自动拨 `127.0.0.1:39877`（auto-start，不监听入站），只有点过 **Stop** 才需要在 `N` 面板按 **Connect**。
4. **升级插件**：按 [README.md](README.md) 的 Option A——checkout 里 `npm run dsh:install`，或用 Release 的 `dsh-blender-plugin-<version>.tgz`（核对 `SHA256SUMS`）装进 DSH profile；registry 上的同名包是第三方 3.0.6，不要装。装完**重启 DSH**。
5. **验证**：`curl -sS http://127.0.0.1:39877/doctor` 或 `blender_session(action="doctor")` 回 `kind=ok`（dsh-TUI 里是 `/blender doctor`）；`blender_inspect(command="get_addon_info")` 为 `addon_version=[2,0,0]` / `protocol=12`；`blender_op(op="catalog")` 为 **39 family / 283 op**。

## 3. 配置文件清理（可选）

- `addonProtocol` 配置项**已删除**（`runtime/config/env.ts` 里 `fileKey: null`），只剩本仓扁平协议；
  `DSH_BLENDER_ADDON_PROTOCOL` 只作为 `/doctor` 环境快照的回显名保留（`owner: 'diagnostic'`，不参与任何协议选择）。
  旧配置里留着也不影响启动，但建议删掉，避免误以为还能切协议。
- 其他 `DSH_BLENDER_*` 配置项不变，见 [`docs/配置参考.md`](docs/配置参考.md)。

## 3.5 回滚点存储统一（3.4 起）

`blender_tx(op=…)` 的两个目标——GUI 会话事务与热无头 worker 的文件级回滚点——现在共用一套存储：

- 新格式：一个目录一份 `manifest.json`（append-only、原子写）+ `NN_label.blend`；`txn` 主目录 `<out>/snapshots`，
  worker 主目录 `<frame>/dsh-checkpoints`，两边互为只读视图（list 都能看到对方）。
- 旧格式只读兼容：旧的 `<label>.blend` 与旧的 `index.json` 仍能被列出并按 label 还原，不需要手工迁移。
- 语义：同名 label 以**最新一条**为准（历史保留）；回写目标落在任一存储目录都会被拒绝。
- **降级注意**：3.3.1 及更早版本只读自己那套清单，读不出新的 `manifest.json`。回退版本前先在旧版本里重新生成快照，
  或保留一份 3.3.1 可读的导出。
- 已知限制：两个进程同时写同一目录是 last-writer-wins（与旧 `index.json` 相同），严格化需要加锁，尚未做。

## 4. 仓库使用方式（v3.0.0 / T15 起）

- **npm 包名**：v3.0.0 起为 `dsh-blender-plugin`，不是 `@dsh-external/dsh-blender-plugin`。v3.0.x–v3.2.x 的升级命令是
  `dsh plugin --profile <profile> add dsh-blender-plugin@3.0.0`。
  **v3.3.1 起这条命令不再是安装路径**：公共 npm registry 上的同名包属于第三方（停在 3.0.6，且是 legacy addon 布局），
  必须按 [README.md](README.md) 的 Option A 从本仓 checkout 或 Release tarball 安装，发布包自带 `lib/` 构建产物。
- **从 Git 使用**需要先构建一次：`lib/` 不再入库，`git clone` 后依次跑 `npm ci --legacy-peer-deps` 和
  `npm run build`（`DSH_CHECKOUT` 只在需要链接 DSH 宿主包时可选）。`prepack` 会自动构建，
  所以 `npm pack`/发布不需要额外步骤。
- 后端 TypeScript 源码在 `runtime/`，编译产物在 `lib/runtime/`；不要手改 `lib/`。

## 5. 历史接口契约

`docs/宿主集成-接口契约.md`、`宿主集成-接口契约-v2.1增补.md`、`v2.2增补.md` 与 TUI 适配文档已删除；
[v2.3 宿主集成契约](docs/宿主集成-接口契约-v2.3增补.md)保留旧选中推送设计与验收，仅供历史查证。
当前集成请从[现行接口](docs/宿主集成-接口契约-v2.3增补.md#现行接口)或[维护者文档入口](docs/README.md)查支持的查询与实现；不要迁移到旧推送路由。

## 6. addon v1.10 / v1.11 / v2.6 追加（无需迁移动作）

- **addon v1.11**：拆成包并改为 zip 安装；命令名、参数、返回结构与 pause 语义不变（protocol 11）。
- **addon v1.10**：N 面板活动状态置顶、环境与角色模型 API 子面板、**暂停 AI 操作**（暂停后只放行只读命令，
  恢复只能由人在 Blender 点）。升级 addon 即可，无配置迁移。
- **v2.6**：回执**只增字段**（`recovered / progress / heartbeat / warnings / scope` 等，不改旧字段语义）；
  `audit_mesh` 新增第五态 `pass_multi_shell`；catalog 增加"不覆盖声明"；写作用域支持集合 + 对象前缀两维。
  升级插件后**重启 DSH**；旧调用参数保持兼容。
- 新增能力（P0–P2）：`img_digest/probe/measure/calib`、`asm_scan/manifest/merge/repair/export/gate`、
  `blockout_base/batch/export/turntable/refsheet`、`visualreport_report`、`shapesolve_solve`、`eval_run`、
  `gate_preflight/checkpoint/deliver` + `deliver_export(require_gate)` —— 都是**新增 op**，用 catalog 查，不替换旧用法。
  3.1 起模型面收口为 7 个工具（§0.3）：GUI 交互用 `blender_py` / `blender_see`，事务用 `blender_tx`，长活和无头作业用 `blender_job`。

> **不覆盖 / 未安装依赖**（迁移后也不要承诺）：landmark/人脸（无 cv2/MediaPipe）、OCR、DXF、
> Open3D / manifold3d / glTF-Validator 未安装，不在支持范围。

## 7. 卸载与回滚（v3.0.0）

### 7.1 卸载 v3.0.0

1. Blender：`Edit ▸ Preferences ▸ Add-ons` → 停用 **DSH Blender Bridge** → 移除；如残留包目录，删除 `scripts/addons/dsh_blender_bridge/`（或你的 Blender 用户 addons 路径下的同名目录）。
2. DSH：从 profile 的 `node_modules/dsh-blender-plugin` 卸载插件包（或从 profile bundle 列表移除）→ **重启 DSH**；随包注册的 blender-modeling skill 会随插件移除，不需要手删用户技能目录。
3. 旧单文件 `dsh_blender_bridge.py`（v2.6.1 及以前）在升级时就必须停用并移除；v3.0.0 不会再加载它。

### 7.2 回滚到 v2.6.2

1. 安装 v2.6.2 的插件包（tag `refactor-base-v2.6.2` / 对应 tarball），不要用 v3.0.0 的目录覆盖；
2. Blender 里停用 v1.11 zip addon，重新安装 v2.6.2 自带的单文件 `dsh_blender_bridge.py`（或 v2.6.2 的 addon 产物），启用后 N → Connect；
3. **重启 DSH**；回滚后的 v2.6.2 是 15 工具面，按 §0.3 对照表换名调用；`addon_version` 应回到 v1.10 / protocol 11，catalog 应回到 34 family / 228 op。
4. v2.6.2 tag 自带 `lib/` 与旧 `runtime/*.mjs`，不需要构建；v3.0.0 的 `lib/runtime` 与 `.ts` 不要混用。
5. 回滚演练记录保存在本地重构工作区，不随仓库发布。
