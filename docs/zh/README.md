# DSH × Blender 直连实时插件

[English](../../README.md)

DSH × Blender 把 DeepSeek Harness 接到 Blender，让 AI 能在真实 Blender 会话里建模、检查、验收和导出。默认走 GUI：先打开 Blender、连接 addon，AI 对着你正在看的场景做“看一眼 → 改一步 → 再确认”。没有 GUI 时，后台无头作业（`blender_job(action="submit", kind="headless")`）仍能执行脚本并返回渲染图。

> 从 v3.3.1 升级？参见 [v4.0.0 迁移步骤](../../MIGRATIONS.md#从-331-升级到-400)，并重新安装同一 Release 中的 Bridge ZIP。

DSH 是主宿主。Antigravity 或其他本地 stdio 客户端可参阅 [MCP 适配指南](../../antigravity/README.md)，其中包含[独立无头冒烟测试](../../antigravity/README.md#核验通用无头链路)。

## 目录

- [功能](#功能)
- [快速开始](#快速开始)
- [工具](#工具)
- [文档](#文档)
- [常见问题](#常见问题)
- [开发](#开发)
- [支持](#支持)
- [许可](#许可)

## 功能

- **GUI 优先的交互式建模。** AI 直接操作你面前的 Blender 会话：查看场景、在持久内核里跑 Python、截取视口或自定义角度、一步一步改并确认。
- **无头作业，但仍有视觉反馈。** 没有 GUI 时，AI 提交后台无头作业（`blender_job(action="submit", kind="headless")`），从中收集脚本日志并取回渲染图。逐步交互需要 GUI 会话；作业通路用于长活或全新场景，保证没人盯着也能干完。带显式 `file` 的只读体检 op（`audit_mesh` / `img_*` / `visualreport_report` / `qc_render_views` / `montage`）没有会话时也能走 `blender_op` 排成同一个无头作业，回执是 `job_id` + `verdict=degraded`，取件后才算结果。
- **参考图量测。** 建模前量轮廓、孔、对称、可读特征和比例；没有标定时返回像素口径，不猜毫米。
- **参数化曲面。** 用截面放样 / 沿路径扫掠 / 四边补片生成可复现的曲面网格，跑连续性、曲率、自交、厚度体检，再导出 GLB；同一份规格得到同一个 `spec_hash` 与同一批顶点，不靠手工捏。点云拟合（fit）、法线偏置（offset）、边界过渡（blend）为纯 numpy 近似（回执带 `residual_mm` / `self_intersections` / `quality:"approximate"`）；BRep 级圆角仍需 OCCT。
- **装配审计与修复。** 校验装配清单，分类穿模、允许的隐藏交叠、接触、间隙、浮空和完全包含，做安全修复，过门后导出 GLB / FBX / OBJ，并生成 manifest 与合并账本。
- **白模与视频参考包。** 用声明式零件搭低模，渲染正交/透视参考视图，输出转台 MP4，供 Seedance 这类视频模型使用。
- **视觉验收与交付门。** 同机位对比渲染与参考图，输出带裁剪和量测的缺陷报告，跑缺陷注入评估；门不是 pass 就拦住交付。 显式指定 `img_diff(min_iou=…, max_hotspots=3)` 后，轮廓门失败时最多提供三处原始像素裁剪建议，按独有像素排序，不写额外裁剪图。 另指定 `hotspot_sheet="new.png"` 可在门失败时生成一张 1:1 拼图，并返回每个面板的坐标；不会覆盖现有文件。
- **自动化与长任务。** `blender_job` 提交渲染或无头作业后立即返回 job id；参数搜索与批量校验在 GUI 会话里通过 `blender_op` 执行。两者都不会全程占用 GUI。无头作业在 `outdir` 扫描到的文件记为 `observed_outputs`，不视为已核实归属的作业产物。需要明确归属时，每个作业使用独立目录。
- **场景选中与 `@` 提及。** 模型可通过只读命令 `get_selection` / `get_collections` 查询当前 Blender 选中与集合；对话里用 `@` 可直接提及场景对象、材质和集合。
- **dsh-TUI 里也能用。** 在 dsh-TUI 里，页脚显示 Blender 通道状态（连接 / AI 暂停 / 渲染 / 作业）；`@` 可以提及场景里的对象、材质和集合；`/blender status|doctor|jobs` 不经过模型直接查状态。这些都要 dsh-TUI 提供对应接缝，没有就自动不启用。

## 快速开始

**先做这一步：安装随包 addon。** 用本仓库提供的 **extension/dsh_blender_bridge.zip**，它必须是你唯一的 Blender 侧 agent 桥：不要安装或启用 `MCP for Blender`、`blender_mcp` 或任何自带 socket 服务的同类 addon（旧 MCP 桥仍监听 127.0.0.1:9876；3.1 本仓 addon 只主动外连，不占入站端口，但两个 Blender 侧 agent 桥会互相干扰）。无关的普通 addon（建模、材质、渲染、资产库）不受影响。请先在 Blender 里安装并启用它，再做后面的步骤。如果按下面安装后仍然用不了，先回来检查是不是这个 addon、有没有启用、有没有 Connect。

### 前置条件

- 已安装并可用的 DSH（DeepSeek Harness）。
- 运行插件用的是 DSH 自带的 Node 运行时；只有从源码构建或走 `npm run dsh:install` 才需要 Node.js **24.9** 或更高版本。Node.js **24.9** 是最低支持版本，CI 使用 Node 24。
- Blender **4.2 LTS** 是发布的端到端基准版本。5.x 属 preview 级支持：CI 在 4.2.10 与 5.3.0 上各跑一遍 addon 的 `extension validate` 校验与 Linux preview 取帧链路（见 [CONTRIBUTING](./CONTRIBUTING.md)）。GUI 模式必须先安装随包 addon；无头模式只需要能找到 Blender 可执行文件。
- addon 兼容性：随包 addon 是唯一需要、也是唯一支持的 agent 桥。其他 addon 与之不冲突；旧的 `MCP for Blender` / `blender_mcp` 不受支持（仍可能占用 127.0.0.1:9876），停用即可，不必卸载。
- 可选：如果你想重新构建插件，需要 DSH 源码 checkout。

### 来源（Provenance）

本仓是 **`sixtysevenlf/dsh-blender-plugin` 的 fork**：原项目的设计、代码与版权归上游所有。上游 Release 停在
**v3.0.6**（legacy addon zip，Blender 的 *Extensions ▸ Install from Disk* 装不上）；3.1+ 的 Gateway、七个模型工具面
与 `extension/` 安装包只在本 fork 的 [Releases](https://github.com/Yscgreedy/dsh-blender-plugin/releases) 发布。
addon 与插件都请从本仓 Releases 下载，不要用上游的包。

### 方案 A：从 checkout 或 release tarball 安装

支持的安装来源是**本仓库与它的 GitHub Release**。npm 发布已关闭：公共 registry 上的 `dsh-blender-plugin` 名字属于第三方（3.0.6）。**不要从 registry 安装同名包**——既不要全局 `npm i -g`，也不要用 registry 名字跑 `dsh plugin add`：那装到的是**别人的包**。

1. **先安装随包 addon。** 从 [最新 GitHub Release](https://github.com/Yscgreedy/dsh-blender-plugin/releases/latest) 下载 `dsh_blender_bridge.zip`；在 Blender 中打开 `Edit > Preferences > Extensions > Install from Disk...`，选择 zip 并启用 **DSH Blender Bridge**。启用后 addon 会自己拨 Gateway（auto-start）；在 3D 视图按 `N` 打开面板，只有在你点过 **Stop** 之后才需要用 **Connect** 重新拨号。

2. **从 checkout（推荐）或 GitHub Release tarball 安装 DSH 插件。**

   - **从 checkout 装。** 仓库文档与测试走的就是这条路：

         git clone https://github.com/Yscgreedy/dsh-blender-plugin.git
         cd dsh-blender-plugin
         npm ci --legacy-peer-deps && npm run build
         npm run dsh:install          # 按发布清单覆盖进 DSH profile，并触发 reload

   - **从 GitHub Release tarball 装。** 每个 release 附 `dsh-blender-plugin-<version>.tgz` 与 `SHA256SUMS`：先核对校验和，再把该 tarball 装进 DSH profile 目录（布局与 `npm run dsh:install` 产物一致）。

   - **DSH Desktop：** 把 Plugins 页面指向 release 产物，或走上面的 checkout 路径；registry 里同名的那条是第三方包，不是本插件。

3. **重启 DSH（仅 DSH Web / DSH TUI）。** `npm run dsh:install` 已自动触发 reload；从 DSH Desktop 的 Plugins 页面安装的用户跳过这一步。

4. **验证安装。** GUI 路线的唯一验收判据是 `doctor` 返回 `kind` 等于 `ok`：

        curl -sS http://127.0.0.1:39877/doctor

   GUI 路线：`curl -sS http://127.0.0.1:39877/health` 和 `/doctor`，`doctor.kind` 必须是 `ok`。

   纯无头路线（不装 addon）：`blender_job(action="submit", kind="headless", script="print('ok')")` 后接 `wait`/`collect`，必须返回作业及其产物。

addon 仍然是唯一支持的 Blender 侧 agent 桥。其他 Blender 侧 agent 桥要停用（旧 MCP 桥仍占 9876；3.1 addon 不占入站端口）；普通建模、材质、渲染、资产类 addon 不受影响。

### 方案 B：让 AI 帮你装

把下面这段提示词交给能执行命令的 AI：

    请先安装并启用最新 GitHub Release 提供的 addon：dsh_blender_bridge.zip。
    如果已有桥接类 addon（MCP for Blender / blender_mcp，或任何 Blender 侧桥接服务
    提供服务的 addon），先停用它；不要卸载用户的其他 addon，也不要要求用户这么做。
    然后从仓库 checkout 安装 DSH × Blender 插件到我的 DSH profile：
    git clone https://github.com/Yscgreedy/dsh-blender-plugin.git
    cd dsh-blender-plugin && npm ci --legacy-peer-deps && npm run build && npm run dsh:install
    （不要从 npm registry 安装这个插件：那个名字是第三方包）
    先读 docs/AI-安装提示词.md 并严格照做；
    最后必须验收：GUI 路线 doctor 返回 kind=ok，
    纯无头路线用 blender_job 的 headless 提交 + wait 能返回产物。
    不要跳过验收，也不要在没验收时声称安装成功。

把完整安装提示词拉到本地：

    curl -fsSL https://raw.githubusercontent.com/Yscgreedy/dsh-blender-plugin/main/docs/AI-安装提示词.md -o AI-安装提示词.md

安装独立的建模 skill（只给不加载本插件的宿主用；DSH 会随插件自动注册，不需要这一步）：

    curl -fsSL https://raw.githubusercontent.com/Yscgreedy/dsh-blender-plugin/main/skills/blender-modeling/install.sh | bash

### 方案 C：从源码构建（开发者）

1. **先安装随包 addon。**

   从本仓库的 extension/ 目录下载 **extension/dsh_blender_bridge.zip**。打开 Blender，进入 Edit > Preferences > Extensions > Install from Disk...，选择该 zip，启用 DSH Blender Bridge。启用后 addon 会主动连接 DSH Gateway（默认 127.0.0.1:39877，不需要点 Connect），不监听端口；升级/替换 addon 后必须重启 Blender（无热重载，旧 3.0.x addon 的 9876 listener 不会自动释放）。如果之前装过单文件 `dsh_blender_bridge.py`，请先停用并移除：3.1 只通过 Blender Extensions 安装这个扩展包。

   只能用这个 addon 作为 agent 桥。若已启用 `MCP for Blender` / `blender_mcp`（或其他 Blender 侧 agent 桥），停用它即可，不必卸载；其他 addon 可以留着。如果后面的安装用不了，先回来检查这一步。

2. **开发者路径：** 克隆仓库并构建。lib/ 是构建产物，不再入库，所以新 clone 必须先构建一次。`npm run setup:dev` 会装好 npm 与 Python 开发依赖（并创建 `.venv`）；除非你在开发这个插件，否则请使用上面的 checkout 或 release tarball 路径。

        git clone https://github.com/Yscgreedy/dsh-blender-plugin.git
        cd dsh-blender-plugin
        npm run setup:dev
        npm run build

3. 把插件加入 DSH profile。一条命令即可（自动解析 profile、只复制变化文件、不动 `runtime/ext`、触发 HMR 并自证 `/health` + `/status` + catalog）：

        npm run dsh:link      # 开发模式：profile 依赖切成 link:<repo>；之后更新用 npm run dsh:reload
        npm run dsh:install   # 发布形态：按 npm 包文件清单覆盖安装目录
        npm run dsh:verify    # 只验证
        npm run dsh:install -- --with-addon   # 顺带把 Blender 扩展放进 user_default

   手工方式（等价，排错时用）：先把 checkout 软链到 profile，再在 profile 的 package.json 里加依赖和 bundle 条目。

        ln -s /absolute/path/to/dsh-blender-plugin <profile>/node_modules/dsh-blender-plugin

   实测数据与安全边界见 [安装与升级-加速方案.md](../安装与升级-加速方案.md)。

    profile 的 package.json：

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

    校验 profile，然后重启 DSH：

        dsh --profile <profile> --dump-config

4. 验收。

    GUI 路线：

        curl -sS http://127.0.0.1:39877/health
        curl -sS http://127.0.0.1:39877/doctor

    GUI 路线唯一验收判据：doctor 返回 kind=ok。没到就是没装好。

    Blender 与 Gateway 由宿主启动：请自行打开 Blender 并启用 addon（扩展会主动拨入 Gateway，不需要点 Connect）；3.1 没有模型侧的启动工具。

    纯无头路线（不装 addon）：

        blender_job(action="submit", kind="headless", script="print('ok')")
        blender_job(action="wait", id="<jobId>")

    作业返回且产物里带脚本日志，就说明无头通路正常。此时 doctor 的 bpy 往返不可达是预期现象。

## 工具

插件提供 7 个模型工具；plan、审计、装配、导出、评估等操作都收在 `blender_op`（39 family / 283 op）里，所以工具面保持很小。

| 工具 | 它能给你什么 |
|---|---|
| blender_session | GUI 会话生命周期与归属：list/status/doctor、attach、claim/release、写作用域 grant/revoke、暂停状态、presence、锁、virtual-gui 同意请求、reload，以及 GUI/worker 生命周期（`target=gui\|worker[:name]`）。Blender 与 Gateway 由宿主管理。 |
| blender_tx | 场景事务与回滚（写工具）：`op=checkpoint\|rollback\|list\|prune\|mark\|revert\|marks\|drop`。破坏性一步之前先留回退点，不要指望改动可逆。 |
| blender_op | 能力目录（`op="catalog"`，39 family / 283 op）与执行入口，覆盖建模、审计、装配、交付、评估；另有 `action=loop\|opt\|preset`。执行 op 需要 ready 的 GUI 会话，例外是「功能」一节列出的带 `file` 的只读体检 op —— 它们无会话也会排成同一个无头作业。 |
| blender_py | 在 GUI 会话或热无头 worker（`target=gui\|worker[:name]`）里执行 Python，内核跨调用保留；`see=true` 顺带回一帧。没有自动回退：要么显式指定 worker，要么提交作业。 |
| blender_see | 从 GUI 会话或热无头 worker（`target=gui\|worker[:name]`）取帧：`viewpoint=viewport\|camera\|custom`、`mode=frame\|sequence`，固定宽高比分档。相机动画与批量渲染走 `blender_job(action="submit", kind="render")`。 |
| blender_job | 唯一作业入口：`action=submit` 配 `kind=render\|headless` 立即返回 job id；`status/wait/collect/cancel/list` 管理作业；`action=tune` 管渲染性能。 |
| blender_inspect | 列出并执行 addon 的可执行只读命令（`command=` + `args=`），并用 `topic=index\|target\|session\|tx\|see\|job\|py\|op\|collab` 提供离线域文档；已删除的写命令返回 `wrong_tool` 提示。 |

3.0 的旧工具名不再注册；完整迁移表（含已退役的作业名与事务子面）见 [MIGRATIONS.md](../../MIGRATIONS.md) §0.3。

## 虚拟显示（virtual-gui）

Windows 与 Linux 上 Gateway 可以为 agent 拉起一个隔离的 Blender GUI。Windows 在 V0 验收后默认 `auto`；Linux 是需要显式开启的 preview。缺依赖时绝不静默启动：`blender_session start kind=virtual-gui` 返回 `stage=config` 和确切安装命令，`/blender doctor --fix`（或 addon 偏好设置按钮）只执行同一份安装计划。一键安装仅限 Ubuntu 22.04/24.04 与 Debian 12 的 `xvfb`（走 `pkexec`）；VirtualGL 必须来自官方仓库，GPU 驱动只检测不安装，不支持的平台给手动命令。详见 [配置参考 §5.7](../配置参考.md)。

## 文档

- 维护者文档与审计跟进：[docs/README.md](../README.md)
- 曲面算法：[skills/blender-modeling/references/曲面算法.md](../../skills/blender-modeling/references/曲面算法.md)
- 操作教程：[docs/操作教程.md](../操作教程.md)
- 配置参考：[docs/配置参考.md](../配置参考.md)
- AI 安装提示词：[docs/AI-安装提示词.md](../AI-安装提示词.md)
- 部署 SOP：[docs/部署SOP.md](../部署SOP.md)
- 第三方安装清单：[docs/给第三方的安装清单.md](../给第三方的安装清单.md)
- DSH 升级适配：[docs/DSH-更新适配.md](../DSH-更新适配.md)
- 架构说明：[docs/architecture.md](../architecture.md)
- 公理化设计审计与演进记录（当前架构以 docs/architecture.md 为准）：[ARCHITECTURE.md](../../ARCHITECTURE.md)
- 建模 skill：[skills/blender-modeling/](../../skills/blender-modeling/)（总入口 · router）+ 7 个任务页 [skills/](../../skills/)
- 从旧版本迁移：[MIGRATIONS.md](../../MIGRATIONS.md)
- 安全策略：[SECURITY.md](./SECURITY.md) · 贡献指南：[CONTRIBUTING](./CONTRIBUTING.md)
- 版本说明：[GitHub Releases](https://github.com/Yscgreedy/dsh-blender-plugin/releases) 与 [CHANGELOG.md](../../CHANGELOG.md)

## 常见问题

| 现象 | 处理 |
|---|---|
| doctor 没回 kind=ok | 检查 Blender 是否在跑、addon 是否已启用并连上（面板里能看到 running）。GUI 路线只认这一条。 |
| 没有 GUI | 逐步交互需要 GUI 会话。用 `blender_job(action="submit", kind="headless")` 提交后台作业，再用 `action="wait"`/`collect` 收取；渲染图从作业产物里取。`audit_mesh` / `img_*` / `visualreport_report` / `qc_render_views` / `montage` 可直接给 `blender_op` 传 `args.file`，无会话也会排同一个无头作业（`job_id` + `degraded`，取件才算）。 |
| 另一个会话正在写同一个场景 | 用 `blender_session(action="grant", scopes=...)` 声明写作用域，或 attach 另一个 GUI 会话；并行作业走 `blender_job` 即可。 |
| 还在启用旧 MCP for Blender / blender_mcp | 停用它（不必卸载），改用随包的 DSH Blender Bridge addon；3.1 桥主动外连不占端口，但两个 agent 桥会互相干扰；旧 MCP 桥仍监听 127.0.0.1:9876。 |
| 图生成了但没附上 | 升级到最新构建（已包含 Windows 路径修复）；仍不行就直接打开返回的路径。 |
| 按下面步骤装完还是用不了 | 先检查 addon：只支持 extension/dsh_blender_bridge.zip，并且必须启用、必须 Connect。 |

## 开发

- Node.js **24.9** 是最低支持版本；CI 使用 Node 24。
- 开发环境：克隆后运行 `npm run setup:dev`，它会探测 Python 3.11+、创建或复用 `.venv`，安装
  `requirements-dev.txt`、`requirements-typecheck.txt` 与 npm 依赖（仅当 `node_modules` 缺失时才跑
  `npm ci --legacy-peer-deps`）。`npm run setup:dev -- --check` 只验证、零写入；
  `npm run setup:dev -- --force` 重建 `.venv`。`.venv` 与 `node_modules` 都不入库。
- Python 测试需要装有 `pytest` 的虚拟环境（virtualenv，由 `npm run setup:dev` 创建）。测试会自动探测
  `.venv`；需要换解释器时用 `PYTHON` 指向别处（Windows 另设 `PYTHONIOENCODING=utf-8`、
  `PYTHONUTF8=1`）；测试直接导入 TypeScript 源码。
- 命令的唯一事实源（构建、typecheck、测试、lint、打包）见
  [`AGENTS.md` §1](../../AGENTS.md#1-commands-single-source)；`lib/` 由 `runtime/` 与 `src/` 构建，不要手改。
- 测试分层、fixture 与各层命令：[`tests/README.md`](../../tests/README.md)。
- 贡献流程：[English CONTRIBUTING](../../CONTRIBUTING.md) · [中文 CONTRIBUTING](./CONTRIBUTING.md)。
- 非 Web 的 DSH profile：`desktop` 由 Electron 托管，但 CLI profile（`acp`、`headless`、`dsh-tui`）可直接装 ——
  `dsh plugin --profile <name> add link:<repo>` 或 `npm run dsh:link -- --profile <name>`。link 路径会**同时**写
  `dependencies["dsh-blender-plugin"]` 与 `dsh.profile.bundles`：只有依赖条目的 profile 不会装载插件。
  `--profile` 既接受目录路径，也接受 `$DSH_HOME/profiles` / `~/.dsh/profiles` 下的 profile 名字。
- 多实例 Gateway 端口隔离：每个实例设 `DSH_BLENDER_GATEWAY_PORT`（例如 `39887`）与 `DSH_BLENDER_WORKDIR`，
  两个 worker 才不会共用同一个 Gateway、作业队列与日志目录。addon 按 `DSHBB_GATEWAY_PORT`（或 addon 偏好，常规就是它）拨号；
  默认 `39877` 是单实例口径。`DSH_BLENDER_HTTP_PORT` 已在 3.4.1 删除，配置文件旧键 `httpPort` 仍被读作 `gatewayPort` 的兼容别名。
- 随包 skill 真源：`skills/blender-modeling/`。

## 支持

如果这个项目对你有帮助，欢迎在爱发电支持开发：<https://afdian.com/a/sixtysevenlf>

## 许可

DSH 宿主插件本体为 BSD-3-Clause（见仓库根 [LICENSE](../../LICENSE)）。随包的 Blender 扩展位于
[`extension/`](../../extension/)，按 GPL-3.0-or-later 分发（见 [extension/LICENSE](../../extension/LICENSE)），
并包含源自 [ahujasid/blender-mcp](https://github.com/ahujasid/blender-mcp) 的 MIT 代码；其版权与 MIT 声明保留在
[extension/NOTICE](../../extension/NOTICE)。随包建模 skill 为 MIT；见 skills/blender-modeling/LICENSE 与 NOTICE.md。
Blender 是 Blender Foundation 的商标。