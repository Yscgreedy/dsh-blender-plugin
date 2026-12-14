---
name: blender-modeling
description: Blender 建模与交付的**总入口（router）**（v3.3.1，GUI 优先，后台作业备用）——本页只放全局语义：7 个模型工具的通道语义、GUI / 后台作业怎么选、单位与尺度、证据链与回执、建模类型 → 工具指路表、三条铁律与回执读法，以及「任务 → 加载哪个子技能」的路由表。具体做法在 7 个子技能里：blender-workflow（通道与状态机）、blender-mesh-craft（网格手艺与已知坑）、blender-refimage（参考图量测 / 轮廓反推 / 白模 / 同机位 QC）、blender-assembly（装配 / 干涉 / 数值门）、blender-delivery（导出 / 强制门 / 最终清单）、blender-render-anim（渲染 / 镜头 / 动画 / 长活）、blender-parallel（多 agent 并行）。触发词：建模、做模型、3D 物体、白模、参考图还原、装配、穿模、浮空、交付导出、验收门、渲染取景、批量出图、多 agent 并行建模、先看哪一页。
compatibility: Blender 5.x（实测 5.3）+ dsh-blender-plugin v3.3.1，7 个模型工具 / 39 个 family / 283 个 op，addon v2.0.0 / protocol 12；GUI 会话需 doctor 返回 kind=ok
license: MIT（融合自 RobLe3/cc-blender-skill 与 arjun988/blender-skills，见 NOTICE.md）
---

# Blender 建模流程

> **v3.3.1 · 2026-11-28 · 技能已分片**：本页是**总入口**，不是全本。配套插件 dsh-blender-plugin v3.3.1：**7 个模型工具**、plan 通道 **39 个 family / 283 个 op**、addon **v2.0.0 / protocol 12**。默认 GUI 优先；无头用于批处理 / 长活 / 全新场景。
> 先把本页读完（它决定你怎么调工具），再按 **§路由表** 只加载当前任务的那一页。**别在本页找配方**——配方、坑表、门表都在子技能里。

先定形状，再走流程，改一步看一眼。**不要一口气写完整个模型再回来看**——每一步都要有画面或数字证据。

> 跨页引用约定：下文提到的「坑一…坑六」「§A.x」「Recipe 5.x」都在子技能里，**章节号跨页保留**；文中 `references/xxx.md` 一律相对 `skills/blender-modeling/references/` 解析。

## 0. 全局语义（每个任务都适用）

### 0.1 当前工具面（7 个模型工具）

| 工具 | 什么时候用 | 关键点 |
|---|---|---|
| blender_session | 会话与通道运维 | list/status/doctor/attach/claim/release/grant/revoke/pause/mark_read/presence；支持 `target=gui\|worker[:name]` 管生命周期 |
| blender_tx | 场景事务与回滚 | checkpoint/rollback/list/prune/mark/revert/marks/drop（写工具）；支持 `target=gui\|worker[:name]` |
| blender_op | 契约层 + 判定/验收/导出/造型 | op=catalog 先查 39 个 family / 283 个 op；执行 op 需要 ready 的 GUI 会话（catalog/dry-run 本地只读、无需会话）；action=loop/opt/preset |
| blender_py | 改一步看一眼 | 在 GUI 会话或热无头 worker（`target=worker`）跑 Python；GUI 跑完 `see=true` 回一帧，离线重活转 `blender_job` |
| blender_see | 看一眼画面 | 统一 GUI / Worker 取帧（`target=gui\|worker`）：viewpoint=viewport/camera/custom、mode=frame/sequence |
| blender_job | 批处理/长活 | 唯一异步作业入口：submit kind=render\|headless 立即回 job id；status/wait/collect/cancel/list；action=tune 管渲染性能 |
| blender_inspect | addon 命令目录 | 默认 help 列出可执行只读命令；command=X args=Y 执行；写命令已删除，会回 wrong_tool |

**硬规则**：
1. **先查目录，不要猜 op**：blender_op(op="catalog")；单族 args={family:"audit"}；算子细节 <family>_help。写错 op 会回 did_you_mean，参数名错会回“不认识的参数”。
2. **写操作先声明写作用域**（blender_session(action="grant", scopes=...)）；只读 op 豁免；多会话并行时必须先声明。
3. **回执先读 verdict，不读 ok**：gate/audit/asm/visualreport/eval 都是 pass|fail|degraded 三态；degraded ≠ 通过；ok 只表示“跑完了”。
4. **数字必须可复算**：尺寸、px_per_mm、bbox、md5、IoU 要带来源；没有标定就不许把像素当毫米。
5. **headless 不必躲 bpy.ops，要躲的是事件型算子**：5.3 的 `blender -b` 有虚拟 window/screen，`object.mode_set` / `mesh.bevel` / `uv.smart_project` / `object.convert` 都 FINISHED 且真生效；真正会失败的是 `mesh.knife_tool`（poll）、`mesh.loopcut_slide` / `mesh.bisect`（CANCELLED 且几何不变）、`view3d.*` / `render.opengl` / `ed.undo`。每步用回执的 `changed` / `faces_delta` 自证，别只看 FINISHED（坑四）。
6. **交付先选 use_case**：`asm_export(use_case="unity"|"unreal"|"godot"|"web")` 一次定好轴向/缩放/叶骨/动画烘焙；默认 `none` 保持旧 kwargs（fbx 不烘焙动画，带绑定资产会静默丢动作）。`print` 用 `deliver_export(fmt="stl")`；**mesh 级 USD 不在交付路径里**——`asm_export` 只出 glb/fbx/obj、`deliver_export` 只出 obj/stl/glb，别的格式回 `ok:false` 不静默降级（`motion_export_usda` 出的是关节运动 USDA，不是 mesh 交付）。
7. **外部资产走 asset 族**：`asset_search(query=…)` → `asset_fetch(id=…, resolution="1k")` → **必须** `audit_mesh` 复检。只接 PolyHaven（免 key）；Sketchfab / Poly Pizza 用 `blender_py`，模板见 `references/资产与生成.md`。

### 0.2 GUI 优先（默认）：交互回路 + 后台作业

- **GUI 回路**（人在 Blender 前）：blender_py / blender_see 走 addon，~50–100 ms/步；blender_see(mode="sequence") 看动画有没有动。
- **后台作业**（没有人看画面）：`blender_job(action="submit", kind="headless", headless={script:...})` 立即拿 job id，再 wait/collect 收产物；渲染用 kind="render" 的声明式参数。**这是异步作业，不是同步交互。**
- **plan 执行**：blender_op 的 op 需要 ready 的 GUI 会话；catalog、dry-run、help 可离线查，不依赖会话。
- **默认先开 GUI**；只有没有人看画面/GUI 不可用时才用后台作业。作业也要“小步提交、拿产物核对”，不要退化成长时间无反馈的批处理。
- **没有 GUI 时的“改一步看一眼”走持久无头内核**：`target="worker"`（`blender_py` / `blender_see` / `blender_tx` 共用同一常驻无头内核，生命周期用 `blender_session(..., target="worker")`）。
  同一个常驻 `blender -b` 里连续执行 + 连续取帧（稳态 ~30 ms），比 `kind="headless"` 每次冷启动 ~2 s 便宜一个数量级；
  `blender_tx(op="checkpoint", label="s1_raw")` 落一档、`blender_tx(op="revert", label="s1_raw")` 一行回到那一档，不用再手工另存 .blend。
  长任务（>1 min）仍然走 `kind="headless"` 作业 —— worker 是串行的，长代码会把它占住。
- **consent / 掉线检查**：`start kind="virtual-gui"` 在 manual 策略下会**等人在会话的「Blender 会话」面板点批准**（默认 20 s，`wait_ms` 可调）——不要自己重试到超时；回 `state=pending` 时说明"面板里点批准后我再 start 一次即可"，别让用户去复制 request_id 跑终端（终端命令只是等价通道）。`attach` 回 `addon_disconnected` / `addon_unresponsive` 时让用户在 Blender N 面板重新 Enable + Connect，不要靠重试。
- `blender_py` 里**不要**写 `wm.read_factory_settings` / `wm.read_homefile`：会把 addon 一起卸掉，工具默认拦下（`factory_reset_blocked`）；要清场景用逐对象删除，或在 worker / headless 里重置。
- **`blender_py` 有回退点，也有「结果未知」口径**：默认 `checkpoint="auto"` 在执行前打一次文件级快照（lease 写通道或大场景可能降级为 `checkpoint=none` + 警告）；成功回执带 `outcome=complete · request_id · checkpoint=py-xxxxxxxx`。**180 s 超时/断线回 `outcome_unknown`——这不等于是失败**，脚本可能还在 Blender 里跑：先 `blender_inspect command=get_scene_info` 看有没有重复材质/节点，或 `blender_tx(op="rollback", label=<checkpoint>)` 退回执行前；确认场景没变再重跑。要跳过快照传 `checkpoint="off"`。
- `script_file` / `file` 给**绝对路径**最稳：相对路径按 `workdir → 工作区 env → Gateway cwd` 解析，缺文件会在起进程前回 `input_missing`。

### 0.3 单位与尺度（先定，后建模）

- 场景单位默认 1 BU = 1 m = 1000 mm（unit_settings.scale_length=1）；写代码前先读 scene.unit_settings。
- 所有尺寸用毫米写进 spec，再统一换算；不要一会儿米一会儿毫米。
- 装配 manifest / blockout / asm_scan 都用 mm 口径；导出前确认 units 字段。
- 参考图没有标尺时只能给像素比例；px_per_mm 必须由已知边长、标尺两端点或 img_calib 标定得到。

### 0.4 证据链与回执

每次关键步骤至少留一种证据：
- 画面：blender_see / blender_see(mode="sequence") / blockout 3 视图 / refsheet 4 视图；
- 数字：audit_mesh / asm_scan / gate_run / visualreport_report / eval_run；
- 文件：manifest/md5/GLB/FBX/OBJ/MP4。

回执里优先看：verdict、top_defects、failures、counts、gate、coverage、warnings、honest_limits。不要把 warnings 当通过。

## 0.7 建模类型 → 工具指路（★ 动手前先查这张表）

| 我要做什么 | 首选 | 备注 |
|---|---|---|
| 不知道该用什么 | blender_op(op="catalog") | 39 个 family / 283 个 op；单族 family=... |
| 基本体/分面硬表面 | bmesh / geo primitives + bevel | 分面件不要 SubSurf |
| 毫米口径建模 | `blender_op(op="geo_box", args={size_mm:[…], unit:"mm"})` | 坐标按 mm 收；回执带 `units{mm_per_bu,scale_length,unit_mode}`；`geo_join` 会先烘 `matrix_world`（阵列后 join 不再塌） |
| 光滑硬表面 | Bevel + Subdivision + shade smooth | Bevel 必须在 SubSurf 前 |
| 布尔开孔/切割 | geo.boolean / K.dsh_geo_api | 先判连接/闭合；保留 cutter 副本 |
| 重复阵列 | Array / 参数化 generator_* | 节距/弦长写进 spec |
| 曲线/管路/线缆 | sweep_build / shape_* | 先算弯折半径 |
| 有机/雕刻 | sculpt_*（numpy 位移笔刷） | 不用 bpy.ops.sculpt.brush_stroke |
| 人形/头型/车壳 | human_* / vehicle_* / shape_* | 有参考图先 shape_plan 拿截面 |
| 参考图量比例 | img_digest → probe/measure → calib | 无标定不写 mm |
| 轮廓反推尺寸 | shapesolve_solve | 拟合后换通路复核 |
| 白模/视频参考包 | blockout_base/batch/refsheet/turntable | 4 视图 + MP4 |
| 多件装配 | asm_manifest → scan → repair → gate → export | 先冻结 manifest |
| 穿模/悬空 | asm_scan / asm_repair / asm_gate | hidden_ok 不是穿模 |
| 同机位像不像 | visualreport_report / qc_render_views | 同机位才可比 |
| 网格毛病 | audit_mesh → fix_repair → audit_mesh | 没修动会回 ok=false |
| 打印检查 | print_report | 低于分辨率会警告 |
| 交付 | asm_export / deliver_export + gate_deliver | 门不过不交付 |
| 参数搜索 | blender_op(action="loop") | 收敛后换通路复核 |
| 判断动画动没动 | blender_see(mode="sequence") | 逐帧 hash + 图 |
| 项目级验收 | gate_run / eval_run | verdict 三态 |
| 参数化曲面（放样/扫掠/补片） | surface_loft/sweep/patch → tessellate → validate → export | 纯 bpy+numpy；细节见 references/曲面算法.md；M3 fit/M5 blend+offset 为近似（quality=approximate） |

## 1. 铁律与回执读法

> §1.1（调用顺序）、§1.4–§1.6（GUI / 无头、spec 与 manifest、什么时候才许写 bpy）在 `blender-workflow`；这里只留每个任务都要遵守的 §1.2 与 §1.3。

### 1.2 三条铁律

**铁律 A：op-first。**
- 有 plan op 就不许手写等价几何/检查。比如装配干涉先 asm_scan，不要自己写 BVH 采样；参考图量尺寸先 img_digest/probe/measure，不要自己读像素猜。
- 有 blockout/shape/vehicle/human/sculpt 等生成器就不许从零 bpy 拼形状；生成器负责基线，细节再补。
- 写 op 前先查 <family>_help 的参数表；参数名写错会回“不认识的参数”，照提示改，不要猜第二遍。

**铁律 B：evidence-first。**
- 每一步至少一种证据：图（blender_see / blockout views / refsheet）、数字（audit/asm/gate/visualreport/eval）、文件（manifest/md5/GLB/FBX/OBJ/MP4）。
- “看起来对”不是证据；没有数字的“完成了”一律视为未完成。
- 数字必须带来源：px_per_mm 来自哪次标定、bbox 来自哪个 op、md5 来自哪个文件。

**铁律 C：verdict-first。**
- audit/gate/asm/visualreport/eval 都是 pass | fail | degraded 三态；degraded 是“没查完/证据不足”，不是通过。
- 只看 ok 会误判：ok=true 只表示程序跑完；结论在 verdict/state 里。
- gate 里 skipped 也会把顶层压成 degraded；跳过不是通过，必须补参数或显式记录为未检查。

### 1.3 回执怎么读（弱模型最容易错的地方）

优先级固定：
1. **verdict / state**：pass/fail/degraded；
2. **top_defects / offenders / failures**：最该改的 1–5 项；
3. **next / hint / fix_hint**：下一步命令或修法；
4. **counts / coverage / warnings**：查没查全、有没有降级；
5. **detail / 全量 JSON**：需要复算时再下钻，不要一上来读几万字。

plan 通道返回 receipt.v2 信封（contract/op/verdict/summary/top_defects/next/images/provenance）。大结果会被截断，完整结果用 out_json 落盘或看 results/；不要因为文本截断就认为 op 没结果。

## 路由表：任务 → 加载哪个子技能（★ 动手前先看）

| 你要做的事 | 加载 | 覆盖的章节 | 自带参考 |
|---|---|---|---|
| 不确定走哪条通道、状态机怎么走、plan 族与 op 怎么查、报错 / 掉线 / 卡住 | `blender-workflow` | §1.1、§1.4–§1.6、§2、§4、§5.1、§5.9–§5.11、§6 | — |
| 形体不像、法线翻、穿模、接缝、收尖、修改器顺序、布尔/开孔、bpy 代码写错 | `blender-mesh-craft` | §3、§0.7.1、§A.4–§A.5.1 | `references/踩坑对照表.md`、`blender-mesh-craft/references/boolean-topology-workflows.md` |
| 有参考图 / 三视图要量尺寸、轮廓反推、白模、同机位对比 | `blender-refimage` | §0.6、Recipe 5.2 / 5.4 / 5.5 | `references/multiview-calibration.md`、`references/参考图通用还原SOP.md` |
| 多零件装配、干涉 / 浮空、数值门、接口对不上 | `blender-assembly` | Recipe 5.3、§A.6、§A.6.1 | `references/验收清单.md` |
| 导出交付物、强制门、缺陷注入评估、交付前逐条打勾 | `blender-delivery` | §0.8、Recipe 5.6 / 5.7 / 5.12、§7 | — |
| 出图、镜头取景、动画 / 爆炸图、长活与耗时、5.2 API 变更 | `blender-render-anim` | §A.6.5 全段 | — |
| 多 agent 并行、分工、写作用域、并行反模式 | `blender-parallel` | §0.5、Recipe 5.8 | — |

**加载规则**：

1. 一次只加载当前任务那一页；跨阶段任务（例如装配 → 交付）按顺序加载两页，不要一次全开。
2. 每页末尾的 **`## 回执契约`** 是硬要求：任务结束时按那个形状回报，缺项就是没做完。
3. 子技能找不到你要的字段时回本页 §0.7 的指路表和 §0.1 的工具面，不要凭记忆编 op 名。
4. 子技能的 `description` 里带触发词，按你的**实际措辞**命中；命中不了就回本页路由表按任务类型选。

## 附录 A. 深水参考与许可

### A.7. 深水参考

需要超出配方的精度时读 `references/modeling-overview.md`（英文原文，含：bpy.ops.mesh 与 bmesh 两套 API 的选择规则、8 种基本体的专业选择、编辑模式工具箱逐条说明、bmesh 精度 API、硬表面 bevel-weight 打法、布尔工具箱、关键修改器、完整 bpy.ops.mesh 速查，以及作者自己标注的未完成项）。

什么时候去读：配方不匹配（需要 bmesh 级精度或自定义操作）；拓扑要求比平时严（动画可用、游戏 LOD）；性能敏感（foreach_set、批量操作）；要用到配方里没列的算子。

**`references/multiview-calibration.md`**（本技能自带）：三视图联立标定的可运行脚本（纯标准库，`--selftest` 自检）+ 判据表 + 取点规则 + "怎么知道标定是对的"的自证口径 —— 走 §0.6.1 时读它。

### A.8. 来源与许可

本技能由以下两个 MIT 许可项目的**建模流程部分**融合改写而成，工具调用一律换成本插件 7 个模型工具的直连链：

- **RobLe3/cc-blender-skill**（`blender-modeling` 及其 `references/overview.md`）——决策树、配方、坑表、深水参考
- **arjun988/blender-skills**（`blender-modeler`）——六步总纲、集合结构、修改器规则、清理清单、MUST / MUST NOT

完整归属与许可见同目录 `NOTICE.md`。上游原版面向 MCP，本版已改写为本插件 7 个模型工具的直连链。
