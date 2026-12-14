---
name: blender-workflow
description: Blender 通道语义与标准建模状态机的执行页：唯一正确的调用顺序、GUI / worker / headless 三条通道怎么选、spec 与 manifest 是合同、什么时候才许写 bpy、plan 通道速查（family / op 计数以主技能为准）、阶段总览与任务卡、每阶段证据产物、新会话开场模板、四条最短路径、常见故障与边界。触发词：怎么调用、走哪条通道、GUI 还是无头、状态机、任务卡、plan 速查、family 查不到、op 参数不知道、报错、卡住、掉线、开场模板、最短路径。
compatibility: Blender 5.x（实测 5.3）+ dsh-blender-plugin v3.3.1；工具面 / family / op 的计数口径以主技能 blender-modeling 为唯一来源
license: MIT（同 blender-modeling；来源与许可见 ../blender-modeling/NOTICE.md）
---

# 运行通道与状态机

> 本页由主技能 [`blender-modeling`](../blender-modeling/SKILL.md) 拆出（v3.3.1 · 技能分片）。
> **章节号保留原编号**（§0.6 / §A.6 / Recipe 5.3 等），跨页引用照旧可读；文中 `references/xxx.md` 一律相对
> `skills/blender-modeling/references/` 解析。全局语义（工具面、GUI/无头、单位、证据链、铁律、回执读法）见主技能。

## 1. 架构优先：这个插件就是建模流程本身（强制）

> 这一节不是建议，是**返工判据**。AI 建模必须跟着插件架构走：先查能力目录，再用 plan 通道的 op 做，每一步拿回执，最后用同一条链验收。不要绕开插件自写一套几何/验收。

### 1.1 唯一正确的调用顺序

任何建模任务，从第一分钟到交付，默认按这个顺序：

1. **看现状**：blender_inspect(command="get_scene_info") / blender_op(op="audit_scene")；确认单位、对象、已有资产。
2. **查目录**：blender_op(op="catalog")；不确定就单族展开 args={family:"..."}；算子细节 <family>_help。
3. **定流程**：按 §2 状态机选阶段；把阶段、输入、验收门写进任务卡。
4. **选通道**：GUI 在就用 blender_py / blender_see 跑交互；GUI 不在就 blender_job(action="submit", kind="headless") 提交 headless 作业；plan op 在 GUI 会话里用 blender_op 执行。
5. **执行一个可验证的小步**：优先 plan op；没有对应 op 才写 bpy/bmesh；每步尽量带回图片或数字。
6. **读回执**：先读 verdict，再读 top_defects / failures / warnings / next；不要只读 ok。
7. **过门**：audit_mesh → asm_scan → asm_gate/gate_run → visualreport；不过门不进入下一步。
8. **交付**：asm_export/deliver_export + manifest/md5 + gate_deliver；产物与回执一起留档。

**允许的例外只有一种**：catalog 里确实没有对应能力，且你已经用 catalog/help 证明过。此时才写 bpy/bmesh，并且仍必须回到插件验收门（audit/asm/gate/visualreport）证明结果。

### 1.2 / 1.3 三条铁律与回执读法（正文在常驻页，这里只指路）

唯一权威位置：主技能 [`blender-modeling`](../blender-modeling/SKILL.md) §1.2–§1.3。要点：

- **铁律 A op-first**：有 op 就不手写等价几何/检查；生成器给的基线之外才写 bpy。
- **铁律 B evidence-first**：每步至少一种图 / 数字 / 文件证据，数字要带来源。
- **铁律 C verdict-first**：audit/gate/asm/visualreport/eval 都是 pass | fail | degraded 三态，`ok:true` 只表示跑完了。
- **回执读取优先级**：verdict → top_defects/failures → next/hint → counts/coverage/warnings → detail。

### 1.4 GUI 优先；无头用后台作业

- **默认先开 GUI**；只有没有人看画面/GUI 不可用时，才用 blender_job 提交后台作业。
- GUI 交互用固定会话：一次 attach，后面 blender_py / blender_see 都在同一会话里做；不要反复重连。
- 后台作业小步提交：submit → wait/collect 拿日志与产物；长渲染/批量用 kind="render" 的声明式参数。
- 每步 see 50–100 ms 是正常；几秒说明走错通道或会话未 ready。
- 长活（>1 min/长渲染/批量）只走 blender_job；GUI 回路只做小步验证。

### 1.5 spec / manifest 是架构的合同

- 建模前先有 spec（尺寸、单位、接口、验收门）；并行前先冻结，所有人只读。
- 多件装配必须有 manifest（id/文件/md5/接口帧/allow 列表）；asm_scan/asm_gate/asm_export 都以它为准。
- 装配前不知道接口关系就写 manifest；不要用“看起来接上了”代替接口表。
- manifest 里的 hidden_ok/allow 是设计内隐藏交叠；不是穿模的免罪符，扩大 allow 必须有理由。

### 1.6 什么时候可以写 bpy/bmesh

- catalog 无对应 op（先用 catalog + help 证明）；
- 需要 op 没暴露的局部编辑（例如某个面的微调），且对象/选择状态明确；
- 生成器/plan op 已经给出基线，只做局部精修。

写 bpy 的约束：
- headless 里 bpy.ops 可用，但要避开事件型算子（knife/loopcut/bisect/view3d/render.opengl/ed.undo）；每步用 `changed` / `faces_delta` 自证（坑四）；
- 每段代码要可重跑、少依赖选择状态；对象按名字取，不要靠“当前选中”；
- 写完立刻回 audit_mesh 或对应门，不许跳过；
- 拓扑改动前 snapshot/checkpoint；不要在没有回退点的情况下 Boolean/合并。

## 2. 标准建模状态机（每一步都有输入/输出/门）

### 2.1 阶段总览

| 阶段 | 目标 | 主要工具 | 出门条件 |
|---|---|---|---|
| S0 规格/草稿 | 定范围、单位、接口、验收门 | 任务卡 + spec.py / manifest.json | 字段完整、无 mm 级臆造 |
| S1 参考量测 | 把图变成 px_per_mm + 尺寸 | img_digest → probe/measure/calib | 标定可复算；无标定只做比例 |
| S2 白模/基线 | 快速出形体比例 | blockout_base/batch、shape_*、vehicle_*、human_* | 3 视图可看、bbox 合理 |
| S3 形体精修 | 放样/截面/特征线/雕刻 | shape_loft/sections/crease、sculpt_* | 尺寸/比例达标；关键特征可指认 |
| S4 硬表面细节 | 倒角/布尔/阵列/扫掠 | geo、fix、uv、sweep、material | 无退化面；法线正确；材质槽稳定 |
| S5 单件体检 | 网格/法线/UV/打印 | audit_mesh、uv_stats、print_report | state=pass（degraded 要补查） |
| S6 装配 | 清单/扫描/修复/门 | asm_manifest → asm_scan → asm_repair → asm_gate | gate verdict=pass；clash/contained/float 已解释 |
| S7 视觉验收 | 同机位像不像 | visualreport_report / qc_render_views | verdict=pass 或明确 unresolved |
| S8 交付 | 导出/参考包/账本 | asm_export / deliver_export / blockout_refsheet/turntable | manifest+md5+gate 回执齐全 |

不要跳阶段。S2 没白模就做 S4 细节，返工率最高；S5 没体检就进 S6，装配门会把问题放大。

### 2.2 任务卡（开工先填，不超过 10 行）

    目标：一句话（做什么、给谁用）
    单位/坐标：mm 或 m；前向轴 -Y；上轴 +Z
    交付：GLB / FBX / OBJ / blend / MP4 / 图
    参考：图路径 + 是否已标定 px_per_mm
    主要件：对象/集合清单
    接口：谁和谁相接、公称间隙、允许交叠
    验收门：audit_mesh / asm_gate / gate_run / visualreport / eval
    禁用：不要做的事（如不要布尔、不要改材质）
    预算：时间/面数/分辨率

没有任务卡就开始建模，等于没有合同；后面所有“像不像/合不合格”都无法判定。

### 2.3 每阶段的证据产物

- S1：img_digest 回执 + 标定表（px_per_mm、两点/已知边长、误差）；
- S2：白模 3 视图 + bbox + GLB；
- S3：截面/站表/特征线参数 + 尺寸表；
- S4：修改器栈说明 + 布尔/阵列参数 + audit_mesh；
- S5：audit_mesh 回执（state/各计数/法线逐壳）；
- S6：manifest + asm_scan + asm_repair 计划 + asm_gate；
- S7：visualreport_report 回执 + overlay/sheet；
- S8：manifest.json + merge_ledger.jsonl + 逐文件 md5 + gate 回执。

证据不齐的“完成”只是半成品；不要交给下游。

## 4. 当前 plan 通道速查（计数口径见主技能；先 `op="catalog"` 再查族）

先 blender_op(op="catalog") 看“什么时候用 / 别用 / 最小骨架”，再单族展开。常用家族：

| family | 用途 | 代表 op |
|---|---|---|
| audit | 网格/场景体检 | audit_scene / audit_mesh / audit_interference / audit_connectivity / audit_gate |
| assembly | 装配清单/扫描/合并/修复/导出/门（family 名 `assembly`，op 前缀 `asm_`） | asm_manifest / asm_scan / asm_merge / asm_repair / asm_export / asm_gate |
| blockout | 声明式白模/批量/参考包 | blockout_base / blockout_batch / blockout_export / blockout_refsheet / blockout_turntable |
| img | 参考图量具 | img_digest / img_probe / img_measure / img_calib / img_rectify / img_crop / img_diff |
| ref | 参考图标定/原生裁剪/可读性 | ref_measure / ref_crop_atlas / ref_readability |
| visualreport | 同机位 QC 报告 | visualreport_report |
| shapesolve | 无头多视轮廓拟合 | shapesolve_solve |
| eval | 缺陷注入/基线评估 | eval_run |
| qc / qc_render | 渲染与图比较 | qc_render_views / qc_compare |
| gate | 项目门/流程 | gate_plan / gate_run / gate_preflight / gate_checkpoint / gate_deliver |
| deliver | 交付导出/核对 | deliver_export / deliver_verify |
| shape | 截面/放样/折线族 | shape_plan / shape_draft / shape_loft / shape_sections |
| vehicle / human / face | 车辆/人形/头型 | vehicle_package / vehicle_base / human_* / face_* |
| sculpt / fix / uv / print / sweep | 雕刻/修复/UV/打印/扫掠 | *_apply / fix_repair / uv_smart_project / print_report / sweep_build |
| material / motion / generator | 材质/机构/参数化 | material_build / motion_* / generator_save / generator_run |
| surface | 参数化曲面候选/质检/导出 | surface_loft / surface_sweep / surface_patch / surface_tessellate / surface_validate / surface_export |
| clearance / calib | 间隙/门标定（前缀 `clear_` / `calib_`） | clear_check / calib_run |
| pipe / plan | 多步链/规划器（前缀 `pipe_` / `plan_`） | pipe_run / plan_load / plan_validate / plan_build |
| contract | 先判定再动手：包络/接口/干涉校验、`destructive_guard`、证据与台账（**无前缀**） | status / check_envelope / check_interface / check_interference / destructive_guard / evidence / ledger / report |
| asset | 外部资产（只接 PolyHaven，免 key） | asset_search → asset_fetch → **必须** audit_mesh 复检 |
| render / render_guard | 渲染占用与等待（无前缀的都是 host-local，不需要会话） | render_state / render_wait / render_reset / render_status |
| montage / gui | 拼图 / GUI 帧与着色 | montage / gui_frame / gui_shading |
| anim / toon | 绑定与形变报告 / 卡通描边 | anim_rig_report / anim_pose_apply / anim_deform_audit / toon_build |
| ext | 外部校验器（host-local） | gltf_validate / ext_mesh_check |

规则：
- op 名拼错会回 did_you_mean；参数名写错会回“不认识的参数”，照提示改。
- `args={family:...}` 要**精确** family 名（`assembly` 不是 `asm`、`clearance` 不是 `clear`、`plan` 不是 `planner`）；写错回 `unknown family` 并列出全部合法 family 名（计数口径以主技能为准）。
- 只读 op 不需要写作用域；写 op 先 grant scopes。
- 大结果会落 results/ 目录；回执文本截断时用 out_json/结果文件。
- plan op 需要 ready 的 GUI 会话；catalog、dry-run、help 在本地只读执行，不需要会话。

## 5. P0–P2 新链路配方（可直接照抄）

> **本页只放 5.1 / 5.9 / 5.10 / 5.11**。其余配方在姊妹页：5.2 / 5.4 / 5.5（`blender-refimage`）、5.3（`blender-assembly`）、5.6 / 5.7 / 5.12（`blender-delivery`）、5.8（`blender-parallel`）。

### Recipe 5.1 GUI 交互式建模（有人看着画面）

    # 1) 一次 attach 到 GUI 会话（后续 py/see 复用同一个会话）
    blender_session(action="attach", instance_id="<gui-instance>")
    # 2) 改一步，同步看一步（图片直接回模型；不是异步 job）
    blender_py(code="...bpy/bmesh 代码...", see=true)      # see 的 max_size 是 120–1600 自由值，默认 560
    # 3) 换角度复核（不动用户视口）
    blender_see(viewpoint="custom", from="7,-7,5", look_at="0,0,1")
    # 4) 动画/修改器有没有动（固定机位采样，不执行代码）
    blender_see(mode="sequence", seconds=2, fps=4, aspect="1:1", max_size=544)   # 帧多，取最小合法档
    # 5) plan op 在同一个 GUI 会话里执行
    blender_op(op="img_digest", args={path:"..."})

判据：py+see 每步约 50–150 ms；如果 see 要几秒，说明会话未 ready 或走错通道。

### 5.9 反模式清单（出现就返工）

| 反模式 | 为什么错 | 正确做法 |
|---|---|---|
| 不查 catalog 就写 bpy | 重复实现插件已有能力，参数/验收口径全错 | 先 catalog；有 op 用 op |
| 自写“像不像”判据 | 和插件 IoU/门口径不一致，无法复现 | visualreport/qc_compare + 尺寸门 |
| 只看 ok 不看 verdict | ok 只表示跑完；degraded 被当通过 | 先读 verdict/state |
| 把 skipped 当通过 | 门没跑过，等于没检查 | 补 args/overrides 或记未检查 |
| 为让 scan=0 乱扩 allow | 真穿模被隐藏，交付后炸 | allow 必须有设计理由 |
| GUI 不在就停工 | 后台作业能照常出图/产物 | blender_job(action="submit", kind="headless") 提交后按 id 收 |
| 每步换 session / 每步冷启动 | 慢且状态丢 | 固定 session + preload |
| 长活同步硬等 | 客户端超时误判失败 | blender_job 提交后按 id 收 |
| 改拓扑前不 snapshot | 无法回滚 | `blender_tx(op="checkpoint")` / gate_checkpoint |
| 用“看起来接上了”代替 manifest | 装配无法复检 | asm_manifest + 接口表 |
| 交付不带 manifest/md5 | 不可复现 | asm_export/deliver_export |
| 把白模当高模交付 | 参考包不是成品 | blockout 只做基线/参考 |
| 照片参考直接算 IoU | 背景掩膜不可信 | 先抠背景/给裁切框 |
| 无标定写 mm | 数字是编的 | img_measure/img_calib 或标 needs_scale |
| 让 VLM 看全图代替数字门 | 看不到 mm 级缺陷 | 数字门 + 局部 crop |

### 5.10 新会话开场模板（直接复制）

    你在 DSH × Blender 插件环境里建模。必须按插件架构走：
    1) 先 blender_op(op="catalog") 查能力，不要自造几何/验收；
    2) 有 plan op 就用 op（需要 ready 的 GUI 会话）；没有才写 bpy/bmesh，并说明理由；
    3) 每步给我图或数字证据；回执先读 verdict，degraded ≠ 通过；
    4) 参考图先 img_digest/probe/measure/calib；无标定不许写 mm；
    5) 多件先 asm_manifest，再 asm_scan/asm_repair/asm_gate；门不过不交付；
    6) 交付用 asm_export/deliver_export，带 manifest/md5/ledger；
    7) 长活走 blender_job（action="submit", kind="render"|"headless"）；交互小步用 blender_py + blender_see。
    任务：<目标/单位/交付/参考图/预算/禁用项>

### 5.11 从零到交付的四条最短路径

**A. 单个硬表面道具**
catalog → blockout_base 或基本体 + Bevel/crease_lines → audit_mesh → 材质/UV（按需）→ qc_render_views → asm_export（单件也可，manifest 仍建议）。

**B. 参考图还原**
img_digest → img_measure/calib → spec 尺寸表 → blockout_base/shape_loft/vehicle_base → visualreport（同机位）→ audit_mesh → asm_export。
如果参数化特征强：shapesolve_solve 反推参数 → 写回几何 → 换通路复核。

**C. 多件装配**
冻结 manifest → 各件 builder → 单件 audit_mesh → asm_scan → asm_repair(policy=safe, dry_run 先看) → asm_gate → asm_export(merge=true) → visualreport/refsheet。

**D. Seedance 基础白模包**
blockout_batch 出 N 件 → blockout_refsheet（4 视图 + 拼图 + refsheet.json）→ blockout_turntable（MP4）→ 检查 units/bbox/forward_axis → 交付到 D:/Blender/<项目>/。

## 6. 常见故障与边界（当前版本）

| 症状 | 原因 | 处理 |
|---|---|---|
| GUI 不在，blender_py/blender_see 报连接失败 | 没有可用的 GUI 会话 | 改用 blender_job(action="submit", kind="headless") 提交后台作业；交互需先开 GUI 并 attach |
| blender_see 很慢/会话频繁漂移 | 会话未 ready 或每步重新 attach | 固定 GUI 会话；blender_session(action="status") 看状态 |
| plan op 在无 GUI 时无法执行 | 该 op 只在 GUI 会话里执行 | 在 GUI 会话里用 blender_op；批处理改用 blender_job(action="submit", kind="headless") + 脚本 |
| 无标定却想要 mm | img_digest verdict=needs_scale | 给 known_len/标尺/两点，或 img_calib；不猜 |
| asm_scan 把设计内交叠报 clash | manifest 没声明 allow/hidden_ok | 先 asm_manifest 声明；不要直接改几何 |
| asm_repair 不动/blocked | 有父级/动画/超 max_move，或 policy=safe | 清父级/关键帧、调 max_move；布尔交人工/aggressive |
| asm_gate degraded | 有 skipped/未检查门 | 补 manifest/参数，不要把 degraded 当 pass |
| visualreport 分数异常低 | 机位/分辨率/裁切不同，或照片背景没抠 | 同机位重渲；给 ref_box/render_box；先抠背景 |
| refsheet MP4 失败 | Blender 构建无 FFMPEG | 看 warnings/degraded，用 PNG 序列或换构建 |
| 交付后无法复现 | 没 manifest/md5 | 用 asm_export/deliver_export 的 manifest + ledger |
| 渲染卡住/超时 | 主线程被渲染占住 | render_state → render_wait；长活走 job |

明确不覆盖/未装依赖：landmark/人脸（无 cv2/MediaPipe）、OCR、DXF、Open3D/manifold3d/glTF-Validator 未安装；不要写成已支持。生物/有机高模、电影级布光/合成、角色绑定动画也不在本 skill 的覆盖范围。

## 回执契约

本页任务结束时按这个形状回：

1. **通道**：走的是 GUI 交互（`blender_py` / `blender_see`）、持久无头内核（`target="worker"`）还是后台作业（`blender_job`，`kind=headless|render`）；作业给 `jobId`，py 给 `request_id`。
2. **阶段**：当前在状态机哪一阶段，本阶段证据属于三类里的哪几类（画面 / 数字 / 文件），各给一个具体产物名。
3. **回执字段**：`verdict`（pass / fail / degraded）、`changed`、`faces_delta`、`warnings` 的实测值；`ok:true` 只表示跑完了，不是通过。
4. **卡住时**：贴 `doctor` / `blender_session(action="status")` 的**实测输出**，不要贴推断；`degraded` 必须写明缺哪一项。
