---
name: blender-parallel
description: 多 agent 并行建模的分工范式（§0.5 全段）：冻结 spec.py 的字段清单、写作用域协议（grant scopes / collection / 对象前缀）、并行期无法互测的固有代价与装配期消化顺序、四条并行反模式、Recipe 5.8 按插件架构分工。触发词：并行、多个 agent、分工、切分、协作、写作用域、grant、scopes、对象前缀、spec.py、冻结规格、冲突、重复建模、并行反模式。
compatibility: Blender 5.x（实测 5.3）+ dsh-blender-plugin v3.3.1；工具面 / family / op 的计数口径以主技能 blender-modeling 为唯一来源
license: MIT（同 blender-modeling；来源与许可见 ../blender-modeling/NOTICE.md）
---

# 多 Agent 并行建模

> 本页由主技能 [`blender-modeling`](../blender-modeling/SKILL.md) 拆出（v3.3.1 · 技能分片）。**章节号保留原编号**（§0.6 / §A.6 / Recipe 5.3 等），跨页引用照旧可读；文中 `references/xxx.md` 一律相对 `skills/blender-modeling/references/` 解析。全局语义（工具面、GUI/无头、单位、证据链、铁律、回执读法）见主技能。

## 0.5 多 Agent 并行建模的分工范式（★ 做大件必读）

并行建模的收益来自“同时做几件独立的事”，不是“让几个模型自由发挥”。必须先把合同冻结，再分头写。

### 0.5.1 第一步永远是冻结规格（spec.py）

所有人只读同一份 spec.py / manifest.json，不许各自定义常量。spec 至少冻结：
- 对象清单、每个件的尺寸/位置/朝向/材质槽；
- 接口表：谁和谁相接、接口平面、公称间隙、允许交叠；
- 单位、坐标系、前向轴（默认 -Y）、上轴（+Z）；
- 验收门：audit_mesh 阈值、asm_gate 要跑哪些门、允许的 hidden_ok 交叠量。

### 0.5.2 写作用域协议（谁写哪个文件）

每个 builder 只写自己的 .py 和对象前缀；并行前用 blender_session(action="grant", scopes=[...]) 声明 collection/prefix 作用域。
归属靠**对象自己带标签**，不靠口头约定：用 `geo_own` 把对象放进自己的集合（`coll="COL_<agent>"`）并打 `dsh.owner` 标签（`owner="<agent>"`）。不要让两个 agent 同时写同一个 .blend 或同一批对象。

### 0.5.3 并行期无法互测 = 固有代价

并行期间各件只能做“单件自证”（audit_mesh + 尺寸/bbox + 单件渲染）；接口对不上是正常的，靠装配后复检消化：
1) asm_manifest 校验清单（id/文件/md5/接口帧/allow 列表）；
2) asm_scan 全对全分类（clash / hidden_ok / contact / gap / float / contained / unresolved）；
3) asm_repair(policy="safe") 只做低风险平移/吸附；布尔/缩放等高风险动作交人工确认；
4) asm_gate 用 manifest 连接图判浮空/接口偏差；export_allowed 只在 pass 时为 true；
5) asm_export 导出 GLB/FBX/OBJ + manifest + merge_ledger。

### 0.5.4 并行反模式（实测踩过）

- 各 agent 自造常量、自写验收判据 → 合并时件对不上，且没人能复现；
- 用“看起来接上了”代替数字 → 穿模/悬空被眼睛放过；
- 在未判连接关系时直接 Boolean/Weld → destructive_guard 会拦；先注册连接/接口；
- 把 hidden_ok（设计内隐藏交叠）当穿模修 → 先读 manifest 的 allow 列表。

### 5.8 多 Agent 并行：按插件架构分工

多 Agent 不是“几个模型同时自由建模”，而是“共享同一份合同，各自只写自己的作用域”。默认分工：

1. **Lead / 架构 owner**：冻结 spec.py / manifest.json；跑 catalog 选路线；分配写作用域；最后跑 asm_gate/gate_run。
2. **Reference builder**：img_digest/probe/measure/calib → 尺寸表 → 更新 spec；不写几何。
3. **Blockout builder**：blockout_base/batch → 白模 + 3 视图；只写自己前缀的对象。
4. **Shape/vehicle/human builder**：按 spec 生成主形体；输出 bbox/截面对照。
5. **Detail builder**：硬表面细节/布尔/阵列/扫掠；拓扑改动前 checkpoint。
6. **Assembly owner**：asm_manifest → asm_scan → asm_repair(policy=safe) → asm_gate；只做装配层。
7. **Verifier**：独立跑 audit/asm/visualreport/eval，不采信 builder 的结论。

写作用域：
- 每个 builder 只写自己的对象前缀与文件；用 blender_session(action="grant", scopes=[...]) 声明 collection/prefix；
- 装配前用 `geo_own`（`coll="COL_<agent>"` + `owner="<agent>"`）按前缀/归属归位（COL_Lights / COL_Camera / COL_VFX / COL_Geo 等），`dsh.owner` 就是可复核的归属证据；
- 任何人不得改别人的对象；接口改动必须回 spec/manifest，不允许“口头约定”。

装配协议：
- 接口表先写：a/b、interface、nominal_mm、tol_mm、allow_overlap_mm；
- hidden_ok/allow 必须有理由（设计内隐藏交叠），不是为了让 scan 变绿；
- 冲突处理顺序：asm_repair(policy=safe) 平移/吸附 → 人工确认布尔/缩放 → 重跑 scan/gate；
- 门不过不合并、不导出；合并导出必须 gate=pass。

并行期验收：
- 单件：audit_mesh + bbox/尺寸 + 单件渲染；
- 装配：asm_scan + asm_gate；
- 视觉：visualreport（同机位）；
- 交付：asm_export + manifest/ledger。

## 回执契约

本页任务结束时按这个形状回：

1. **分工**：谁写哪些对象前缀 / collection / 文件，`spec.py` 冻结了哪几个字段（尺寸、接口、单位、验收门）。
2. **作用域**：每个 builder 的 `grant scopes` 原文；有并行写同一 .blend 或同一批对象的，直接记为反模式。
3. **装配期**：`asm_manifest` → `asm_scan` → `asm_repair` → `asm_gate` 的逐步结果，不许跳步。
4. **返工项**：接口对不上的件、处理方式（修 / 让 / 接受）与代价说明。
