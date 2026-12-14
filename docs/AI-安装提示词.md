# 让 AI 助手把插件装对（可直接复制的提示词）

**为什么需要这一页**：直接把仓库地址丢给 AI，常见翻车姿势是 —— 跳过 docs/zh/README.md「前置条件」直接构建；自己编 `blenderExe` / 端口 / 配置项；把"命令跑完了"当成"装好了"；不跑 `doctor` 就宣布成功。
下面这段提示词把「**先读 → 再装 → 按判据验收**」写成硬要求，复制粘贴即可。

> **当前版本口径（2026-11-21）**：插件 **v3.3.1** · **7 个模型工具** · plan catalog **39 family / 283 op** ·
> Blender 侧 addon **v2.0.0**（protocol **12**）· Gateway `127.0.0.1:39877` · addon 主动连接 Gateway（无入站端口）。
> **验收判据**：GUI 路线 = `doctor` 回 `kind=ok`；纯无头路线（不装 addon）= `blender_job(action="submit", kind="headless")` + `wait`/`collect` 拿到产物
> （doctor 的 bpy 往返不可达属预期）。**GUI 不再是唯一门**：后台无头作业可独立建模。

---

## ① 通用提示词（任何 AI 助手）

~~~text
请帮我从这个仓库的 checkout 安装 DSH × Blender 插件（不要从 npm registry 装：那里同名的 dsh-blender-plugin 是第三方旧版 3.0.6）：

动手前的要求（必须遵守）：
1. 先完整阅读仓库里的 docs/zh/README.md：前置条件、Quick start 的 checkout / Release tarball 安装、常见故障，以及 AGENTS.md。
2. 逐条核对 5 条前置条件；缺哪条先告诉我，不要跳过，也不要替我决定。
   当前版本：插件 v3.3.1 / 7 个模型工具 / plan catalog 39 family / 283 op / addon v2.0.0（protocol 12）。
   注意：npm 发布已关闭（registry 同名包是第三方 3.0.6），安装走 `git clone` → `npm ci --legacy-peer-deps && npm run build` → `npm run dsh:install`；备选是 GitHub Release 的 tarball + SHA256SUMS。不要从 registry 安装同名包（全局 npm i -g 或用 registry 名字跑 dsh plugin add 都不行）。
3. 严格按 docs/zh/README.md「快速开始」的安装步骤执行（装随包 addon → 从 checkout / Release tarball 装进 profile → 重启 DSH → 验证）；配置项只从 docs/配置参考.md 里取，不要自己编路径 / 端口 / 配置名。
4. 验收判据（按路线二选一，另一条不适用时说明原因）：
   · GUI 路线：curl -sS http://127.0.0.1:39877/doctor → kind=ok，且 blender_see(aspect="16:9", max_size=1024) 回一帧图；
   · 纯无头路线（不装 addon）：blender_job(action="submit", kind="headless", script="print('ok')") →
     blender_job(action="wait", id="<jobId>") 回产物（doctor 的 bpy 往返不可达属预期，不是没装好）；
   两条路线都要：blender_op(op="catalog") 能列出 39 family / 283 op。
   没到对应判据不许说"安装成功"；失败就按本页 ④ 的表逐条排查。
5. 每一步都把原始回执贴给我，不要只给结论。
6. 装完并验收通过后，必须主动告诉我当前版本能力（照 §③.5，用你自己的话复述，不要漏）：
   GUI 会话（blender_py / blender_see）、场景事务（blender_tx：checkpoint / rollback）、后台无头作业（blender_job：render / headless）、
   参考图量具 img_digest/probe/measure/calib、
   装配 asm_scan/manifest/merge/repair/export/gate、白模 blockout base/batch/export/turntable/refsheet、
   同机位 QC visualreport_report、无头轮廓拟合 shapesolve_solve、缺陷评估 eval_run、
   强制门 gate_preflight/checkpoint/deliver + deliver_export(require_gate)。
   并明确说明「landmark/人脸（无 cv2/MediaPipe）、OCR、DXF、manifold3d 不在支持范围；glTF-Validator / Open3D 是可选外部通路，用 npm run setup:ext 安装，未装时 ext.* 回 ok:false」。
~~~

## ② DSH 用户（仓库已在本地工作区）

~~~text
读 dsh-blender-plugin/docs/zh/README.md 的「前置条件」「快速开始」「常见问题」与 AGENTS.md，
按「快速开始」的步骤把这个插件装进我的 DSH profile（构建（必须）→ 配置 → 装进 profile → 起 Blender → 验证）。
装完跑 blender_session(action="doctor")，kind=ok 才算成功；不是 kind=ok 就按「常见问题」排查，并把原始回执贴给我。
（纯无头路线不装 addon 时，doctor 的 bpy 往返不可达属预期：改用 blender_job(action="submit", kind="headless") + wait/collect 收产物自证。）
验收通过后，请主动告诉我当前版本（v3.3.1）的新能力：
· GUI 会话：blender_py 在已 attach 的会话里跑 Python（持久内核）、blender_see 取帧；
  后台作业：blender_job 唯一提交面（render / headless，submit 回 jobId，wait/collect 收）；
· 场景事务：blender_tx（checkpoint / rollback / mark / revert，破坏性一步之前先留回退点）；
· 曲面算法（v2.6.2 新增）：surface_loft/sweep/patch → tessellate → validate → export；M3 fit / M5 blend+offset 为纯 numpy 近似（quality=approximate，回执带 residual/self_intersections）；
· 参考图量具 / 装配 / 白模与转台/refsheet / visualreport / shapesolve / eval_run / 强制门（详见 catalog）；
· 场景只读选中与集合查询（get_selection / get_collections）及 @ 场景提及可用（addon 需 v2.0.0+）；
· addon v2.0.0 起 N 面板有「暂停 AI 操作」（恢复只能人在 Blender 点）；
· 不覆盖：landmark/人脸、OCR、DXF、manifold3d；glTF-Validator / Open3D 需先 npm run setup:ext（未装时 ext.* 明确 ok:false + readiness）。
并说明升级插件后必须重启 DSH、Blender 侧 addon 要 v2.0.0+（旧 MCP for Blender 自 v2.3 起不再支持）。
~~~

## ③ 装完让 AI 自检（GUI / 无头两套）

~~~text
blender_session(action="doctor")          # kind=ok ？（真跑一次 bpy 往返）
blender_op(op="catalog")                  # 39 family / 283 op 能列出来？
skill(name="blender-modeling")            # 随包 skill 能加载？（v2.2.0 起自动注册，无需另装）
blender_inspect(command="get_addon_info")     # addon_version=[2,0,0] + protocol 12？
blender_inspect(command="get_activity_state") # 选中/activity 命令在不在？
blender_inspect(command="get_collections")    # 集合模式的数据源在不在？

# GUI 不可用时（后台无头作业；不需要打开 Blender 窗口）
blender_job(action="submit", kind="headless", script="print('ok')")  # 立即回 jobId
blender_job(action="wait", id="<jobId>")                               # 收日志与产物
~~~

## ③.5 装完必须告知主人（v3.3.1 的"顺手通知"要求）

> 这一节是给**安装插件的 AI** 看的硬要求：验收通过后，用你自己的话（中文优先）把下面几点告诉用户，不要省略。
> 用户装插件通常只关心"能干什么"，不会去翻 CHANGELOG —— 所以由你转达。

1. **版本口径**：插件 v3.3.1、7 个模型工具、plan catalog 39 family / 283 op、addon v2.0.0（protocol 12）；
   装完/升级后必须**重启 DSH**（插件是启动时装载的模块）。
2. **GUI 交互 + 后台作业**：`blender_py` / `blender_see` 在已 attach 的 GUI 会话里做「改一步看一眼」；
   `blender_job` 是唯一作业提交面（render / headless，submit 立即回 jobId，`wait`/`collect` 收产物与日志）。
   没有 GUI 时用后台无头作业；**GUI 不再是必需条件**，但 GUI 可用时仍是最顺手的看图方式。
3. **曲面算法（v2.6.2 新增）**：`surface_loft / surface_sweep / surface_patch → surface_tessellate →`
   `surface_validate → surface_export`；纯 bpy+numpy，单位 mm、同 spec 可复现；verdict 三态（`fail` 不静默成 pass，
   `degraded` 不等于通过）。**M3 fit、M5 blend/offset 已补为纯 numpy 近似**（`quality:"approximate"`：fit 看 `residual_mm`，offset 看 `self_intersections`；稳健 BRep 圆角/偏置仍需 OCCT）。
4. **新能力面（P0–P2）**：参考图量具 `img_digest/probe/measure/calib`；装配 `asm_scan/manifest/merge/repair/export/gate`；
   白模 `blockout_base/batch/export/turntable/refsheet`；同机位 QC `visualreport_report`（verdict-first）；
   无头轮廓拟合 `shapesolve_solve`；缺陷评估 `eval_run`；强制门 `gate_preflight/checkpoint/deliver` +
   `deliver_export(require_gate=true)`；固定机位序列帧用 `blender_see(mode="sequence")`。
5. **场景选中查询与 `@` 提及**：对话里输入 `@` 可提及场景对象/材质/集合，模型也可调用 `blender_inspect(command="get_selection")` / `get_collections` 读取当前选中（含编辑模式点/线/面、姿态骨骼、曲线/晶格点 `selection.sub`）与集合；
   activity 四态可查（`get_activity_state`）；需要本仓 addon v2.0.0+。
6. **暂停 AI 操作**（addon v2.0.0）：N 面板顶部按钮，暂停后写操作被拒绝、只读仍可用；恢复只能由人在 Blender 里点。
7. **不覆盖 / 可选外部通路（请如实告诉用户）**：landmark/人脸（无 cv2/MediaPipe）、OCR、DXF、
   manifold3d 不在支持范围；glTF-Validator / Open3D 是**可选**外部通路——`npm run setup:ext` 装到
   `runtime/ext/`，`npm run check:ext` 或 ext.* 失败回执的 `readiness` 报告两条通路状态（未装时 `ok:false`，
   不是几何失败）。catalog 的"不覆盖声明"也写明生物/有机造型、电影级布光/体积/合成、角色动画绑定不覆盖。
8. **addon 兼容性（重要）**：v3.0 起只支持本仓 [`extension/dsh_blender_bridge.zip`](../extension/dsh_blender_bridge.zip)（Blender 扩展包，v2.0.0+ / protocol 12；在 Blender 里用 `Edit ▸ Preferences ▸ Extensions ▸ Install from Disk...` 安装）。
   若装的是旧单文件 `dsh_blender_bridge.py` 或旧 `MCP for Blender` / `blender_mcp`，先停用（旧单文件可移除；桥接类 addon 只需停用，不必卸载），再装 zip；否则场景查询与模型工具都可能连不上。
   其他普通 addon 不受影响；不要卸载或停用用户的其他 addon（只需停用桥接类 addon）。
   —— 请把这条如实告诉用户，并给出迁移步骤（[MIGRATIONS.md](../MIGRATIONS.md)）。

## ④ 什么算失败（拿到这些回执就别宣布成功）

| 回执 | 含义 | 处置 |
|---|---|---|
| `blender-unreachable` | Blender 没跑，或 addon 没 Connect | 人工在 Blender 里启用 addon 后按 `N` → Connect；Gateway 由宿主启动（重启 DSH）；纯无头改用 `blender_job(kind="headless")` |
| `addon-unresponsive`（`/doctor` 的 `addon.kind`） | Gateway 有 addon 实例，但 addon 在预算内（3s）没回 `execute_code` 的 bpy 往返（超时） | 确认 Blender 在运行且「DSH Blender Bridge」已 Connect；等长命令/渲染结束，必要时重启 Blender；`op=start` 只管 39877 Gateway，不修这条通道 |
| `addon-error`（`/doctor` 的 `addon.kind`） | addon 明确回了错误（非超时，如「AI 操作已暂停」/ 脚本报错 / `BUSY_RENDER`） | 按报错修；渲染中则等渲染结束或用 `render_wait`；不是主线程忙，不用反复重试 |
| `main-thread-busy` | 主线程被渲染 / 模态操作占住 | 等它空下来，或改走 `blender_job(kind="render"|"headless")` |
| 后端不可用 | Gateway/后端进程没起来 | 重启 DSH 宿主（Gateway 生命周期由宿主管理） |
| 工具数 / op 数与文档不符（如仍是旧目录） | 插件/lib 与宿主版本不一致，或升级后没重启 | 重新安装 v3.3.1 → **重启 DSH** → `blender_op(op="catalog")` 复核 39/283 |
| `value is not lossless JSON` | 宿主与插件的回执契约不匹配（旧版或未重载） | 升级到 v3.3.1 后**重启 DSH**，再跑一遍验收 |
| 写操作被拒绝 | 别的会话持有写作用域（或被人类改动阻塞） | `blender_session(action="grants")` / `mark_read`，别强抢 |

## ⑤ 给仓库维护者：让 AI"先读 README"的四个抓手

1. **`AGENTS.md`（本仓库根目录）** —— DSH / Claude Code / Cursor / Codex 等助手在仓库内工作时**自动加载**，是最硬的一道。
2. **README 首屏的一段话** —— 用 AI 的人通常是把仓库地址直接丢给助手，助手第一件事就是读 README 首屏。
3. **失败回执指向文档** —— 让"没读 README 的人"在最容易卡住的地方（通道连不上）被明确告知去读哪一节。
4. **提示词模板（本页）** —— 由用户粘贴，任何助手都吃这一套，不依赖助手是否支持约定文件。
