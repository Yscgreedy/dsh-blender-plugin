---
name: blender-delivery
description: 把结果变成可交付物：§0.8 交付与验收口径、Recipe 5.6 强制门交付、Recipe 5.7 缺陷注入评估（改门前先跑）、Recipe 5.12 门与评估的当前口径、§7 交付前最终清单（逐条打勾）；含 gate_preflight / gate_checkpoint / gate_deliver 三态语义、require_gate 行为、use_case 导出预设与 honest_limits 写法。触发词：交付、导出、GLB、FBX、OBJ、STL、USD、use_case、unity、unreal、godot、门、gate、require_gate、blocked、degraded、交付清单、最终检查、缺陷注入、eval_run。
compatibility: Blender 5.x（实测 5.3）+ dsh-blender-plugin v3.3.1；工具面 / family / op 的计数口径以主技能 blender-modeling 为唯一来源
license: MIT（同 blender-modeling；来源与许可见 ../blender-modeling/NOTICE.md）
---

# 交付、导出门与最终清单

> 本页由主技能 [`blender-modeling`](../blender-modeling/SKILL.md) 拆出（v3.3.1 · 技能分片）。**章节号保留原编号**（§0.6 / §A.6 / Recipe 5.3 等），跨页引用照旧可读；文中 `references/xxx.md` 一律相对 `skills/blender-modeling/references/` 解析。全局语义（工具面、GUI/无头、单位、证据链、铁律、回执读法）见主技能。

## 0.8 交付与验收（先读这一节，再写最后一步）

交付前按顺序：
1) audit_mesh（单件网格）→ 2) asm_scan（多件穿模/悬空）→ 3) asm_gate / gate_run（项目门，三态）→ 4) visualreport（同机位像不像）→ 5) asm_export（GLB/FBX/OBJ + manifest + merge_ledger）→ 6) 需要视频参考包再加 blockout_refsheet/turntable。
- 门不过（verdict≠pass）不交付；degraded 要补证据，不许当通过。
- 交付物必须有 manifest（units/bbox/objects/md5）+ 回执 + 限制说明；没有 md5 的“交付”不可复现。
- 非合并的 asm_export 若 gate 非 pass：文件会写出但 verdict=fail + warnings，不可直接当出厂件；合并导出门不过不写盘。
- **格式覆盖边界**：`asm_export` 只出 **glb / fbx / obj**（别的格式回 `ok:false`，不静默降级）；`deliver_export` 只出 **obj / stl / glb**（打印件走 `fmt="stl"`）。**mesh 级 USD 不在本插件的交付路径里**——`motion_export_usda` 出的是关节运动 USDA；真需要 mesh USD 只能 `blender_py` 自己调 Blender 的美元导出器，并自行补 manifest/md5，那一段没有门覆盖。
- 拓扑改动前先 `blender_tx(op="checkpoint")` 或 `gate_checkpoint`；对象级 mark/revert 不含拓扑。

### Recipe 5.6 强制门交付

    # 先体检/留回退点
    blender_op(op="gate_preflight")
    blender_op(op="gate_checkpoint", args={label:"before_delivery"})
    # 先过门再导出（不过门 blocked，不写盘）
    blender_op(op="gate_deliver", args={
      dir:"D:/out", spec_path:"gate.json", name:"model", fmt:"obj", verify:true
    })

deliver_export 也支持 require_gate=true；gate_deliver 是弱模型/交付流程的一键强制路径。degraded 要显式 allow_degraded 并说明，不能静默变绿。

### Recipe 5.7 缺陷注入评估（改门之后先跑它）

    blender_op(op="eval_run", args={
      suite:"assembly", out_json:"D:/out/eval.json"
    })

读数：capture_rate / missed / false_positive / baseline_pass；assembly/reference 绿、core 缺依赖时 degraded 是正常。capture_rate 只代表合成缺陷集，不等于真实项目通过率。

### 5.12 门/评估的当前口径（别记旧版）

- gate_run / asm_gate / visualreport / eval 都是三态：pass / fail / degraded；ok 只在 pass 时为 true。
- gate 里 skipped 会把顶层压成 degraded；degraded 要补证据，不能静默变绿。
- eval_run 的 capture_rate 只代表合成缺陷集；改门后跑一次，记录 baseline/missed。
- 同机位 visualreport 的 IoU 是轮廓必要条件，不是整体像不像；跨机位/引擎分数不可比。
- asm_export 非合并导出 gate 非 pass 时文件会写出但 verdict=fail + warnings，不可当出厂件。

## 7. 交付前最终清单（逐条打勾）

1. 单位/前向轴/上轴已确认；所有尺寸来自标定或 spec，不来自猜。
2. 单件 audit_mesh 通过；拓扑改动前有 `blender_tx(op="checkpoint")` 或 `gate_checkpoint`。
3. 多件 asm_manifest 校验通过；asm_scan 分类已看（clash/contained/float/unresolved 为 0 或已解释）。
4. asm_gate/gate_run verdict=pass；degraded/failed/skipped 已补证据，不是当通过。
5. 同机位 visualreport/QC 已看；IoU 与尺寸/接口/装配门交叉一致。
6. 交付文件有 manifest（units/bbox/objects/md5）+ ledger；回执可复算。
7. 限制/风险已写进回执：无标定、无外部依赖、MP4 无 alpha、非合并 gate 非 pass 等。
8. 变更过的门/工具，已跑 eval_run 或对应 selftest，并记录 capture_rate/基线。

> 记住：**画面是证据，数字是判据，verdict 是结论**。不要用“看起来对”代替任何一条。

## 回执契约

本页任务结束时按这个形状回：

1. **导出参数实取值**：`use_case` 与它决定的轴向 / 缩放 / 叶骨 / 动画烘焙，取自 manifest 与 ledger 的记录，不是你以为的值。
2. **门**：三态 `verdict` + `require_gate` 是否生效；`blocked` 时给 gate 的 `failures` 原文，不要转述。
3. **产物**：每个文件的路径、字节数、md5；没有 md5 的不算交付。
4. **honest_limits**：没验证的项逐条列出来，禁止当成通过；`degraded` 一定要说清缺哪一项。
