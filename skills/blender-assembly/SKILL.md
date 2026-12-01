---
name: blender-assembly
description: 多零件装配的完整闭环：Recipe 5.3（清单 → 扫描 → 安全修复 → 门 → 导出）、A.6 唯一的权威数值门清单、A.6.1 交接前必跑的三条命令与一张回执；含 clash / hidden_ok / contact / gap / float / contained / unresolved 七类判定口径与白名单（allow）写法。触发词：装配、拼装、拼件、干涉、穿模、浮空、悬空、接缝、对齐、清单、manifest、asm_scan、asm_gate、数值门、验收门、pass、degraded。
compatibility: Blender 5.x（实测 5.3）+ dsh-blender-plugin v3.3.1；工具面 / family / op 的计数口径以主技能 blender-modeling 为唯一来源
license: MIT（同 blender-modeling；来源与许可见 ../blender-modeling/NOTICE.md）
---

# 装配、干涉与数值门

> 本页由主技能 [`blender-modeling`](../blender-modeling/SKILL.md) 拆出（v3.3.1 · 技能分片）。**章节号保留原编号**（§0.6 / §A.6 / Recipe 5.3 等），跨页引用照旧可读；文中 `references/xxx.md` 一律相对 `skills/blender-modeling/references/` 解析。全局语义（工具面、GUI/无头、单位、证据链、铁律、回执读法）见主技能。

### Recipe 5.3 装配：清单 → 扫描 → 安全修复 → 门 → 导出

    # 1) 清单（id/文件/md5/接口/allow）
    blender_op(op="asm_manifest", args={action:"build", parts:[...]})
    # 2) 全对全分类（clash/hidden_ok/contact/gap/float/contained/unresolved）
    blender_op(op="asm_scan", args={manifest:"assembly.json"})
    # 3) 低风险修复：safe 只做 translate/snap，硬禁布尔/缩放；先 dry_run
    blender_op(op="asm_repair", args={manifest:"assembly.json", policy:"safe", dry_run:true})
    # 4) 门（verdict 三态；export_allowed 只在 pass）
    blender_op(op="asm_gate", args={manifest:"assembly.json"})
    # 5) 交付导出（GLB/FBX/OBJ + manifest + merge_ledger）
    blender_op(op="asm_export", args={
      manifest:"assembly.json", merge:true, dry_run:false,
      out_dir:"D:/out", name:"assembly",
      formats:["glb","fbx","obj"], ledger:true,
      use_case:"unity"           # 无预设=旧 kwargs；unity/unreal 出 fbx 且 bake_anim=true
    })
    # 回执与 manifest 都会带 use_case + 解析后的 export_options；verify 仍只看魔数/大小/md5，
    # 想证明动画真的进了文件要另外在引擎侧导入一次（honest_limits 已写）。

边界：hidden_ok 是 manifest 里声明允许的隐藏交叠，不是穿模；不要为了让 clash=0 随意扩大 allow。非合并导出 gate 非 pass 时文件会写出但 verdict=fail + warnings，不可当出厂件。

### A.6. 数值门清单（交付 / 交接前逐条过）★**本节是唯一的权威门表**，其余章节一律引用它

> v1 这一节只有"清理清单"，实测证明**肉眼验收不可靠** —— 这里给每条判据配上可命令与字段。
> 单件交付跑 ①–④，装配完成后跑 ①–⑧。**缺字段 = 没跑**。
>
> ★ **三态口径（当前版本，比"红/绿"多一态）**：`audit_mesh` / `audit_scene` 顶层给 `state`（等价字段 `verdict`）= `pass` / `fail` / `degraded`。
> `clean` 收紧为"**查完了而且没缺陷**"⇒ `degraded` 时 `clean=false`。**`clean=false` 有两种成因**（确有缺陷 / 没查完），
> 必须看 `state` + `reason`；`degraded` 的处置是**补查**（不是放过，也不是当失败）。

| # | 门 | 判据 | 怎么跑（命令 → 看的字段） |
|---|---|---|---|
| ① | 重复点 / 松散几何 | 0 孤立点、0 松散边 | `audit_mesh` → `totals.loose_verts=0` **且** `totals.loose_edges=0`（+ `remove_doubles`） |
| ② | 流形 | 0 非流形边（有意开口除外） | `audit_mesh` / `audit_scene` → `totals.nonmanifold_edges=0`；⚠ `audit_scene` 默认**不跑自交** ⇒ `state=degraded`，要当门用必须传 `self_intersect=true` |
| ③ | 开边 | 0 开边（闭合件口径） | `audit_mesh` → `totals.boundary_edges=0`、`objects[i].closed=true` |
| ④ | 法线 | **逐连通壳**一致朝外（不是"总 `signed_volume > 0`"） | `audit_mesh` → `objects[i].normals_state`（`pass`/`fail`/`unknown`/`n/a`）+ `normals_shells[]`（逐壳 `state`/`signed_volume`/`nested`）；⚠ `closed=false` ⇒ `normals_outward=null`（开放网格没有"整体朝向"这回事）；`normals_state=unknown` ⇒ **不给 pass**（无其它缺陷时 `state=degraded`，有缺陷时 `state=fail`，看 `normals_reason`） |
| ⑤ | 尺寸 | 关键 bbox 与 `spec.py` 偏差 ≤ 公差（军模级 ±3mm） | `audit_measure` → `items[].size_mm` |
| ⑥ | 浮空 | 0 悬空件（可见浮块 = 最长 bbox 边 ≥ 全模型 1%） | `audit_connectivity` → `gate.state=pass` **且** `floaters=[]`（⚠ 顶层**没有** `state`；**别拿"分量数=1"当判据** —— 贴而未焊天然是多分量）/ `audit_snap_floaters`（默认只报告）/ `audit_gate` 的 `state` |
| ⑦ | 穿模 | 无异常互穿；允许的隐藏交叠白名单化 | `audit_interference` → `verdict` + `volume_mm3`（⚠ `unresolved` = **判不了**，不是"无干涉"；贴合接触常给 `unresolved`）+ `audit_overlap` → `pair_count`（⚠ 贴合会 ≥1；`analyzed=false` ≠ 无重叠） |
| ⑧ | 隐藏交叠 | 逐接口交叠量对齐**本 spec 明文**的 `overlap_mm`（坑二：**无通用倍数 / 百分比 / 下限**；不改可见轮廓、不捅穿薄壳） | `audit_measure` → `pairs[].axis_overlap_mm`（**仅接口法线与世界轴一致且轴对齐盒适用时作粗筛**；旋转接口沿接口局部坐标量真实表面）+ `audit_connectivity`（同一对件若同时报浮空，"交叠"不成立） |
| ⑨ | 形体 | 固定机位对照图 + 数值 bbox（两条都要） | `qc_render_views`（固定机位 + `res=[1024,1024]`，单图 ≤1300×1300 的像素预算内）+ `audit_measure`；**IoU 只判轮廓**，盲区见 §0.6.2 |
| ⑩ | 面数 | 对三角面预算 | `audit_scene` / `audit_gate` 的 `tris`（只看数，不看状态） |
| — | 证据留档 | 源一变即作废 | `fingerprint.digest` + `.blend` 的 md5 |

**MUST**：非破坏到导出阶段；对象一建就命名（GEO- 前缀）；blockout 与成品分离；布尔 / 导出前应用变换；
**多 agent 时先冻结 spec.py 与接口表**；每个件交付带数值证据。
**MUST NOT**：轮廓没认可就删 blockout；过早 apply 所有修改器；留默认名；没有比例参照就开始建模；跳过清理；
**用单张成品图验收形体**；**在法线未验证的前提下下穿模结论**；**拿单视 IoU 当"整体像不像"**。

### A.6.1 交接前必跑（P0-4）：三条命令 + 一张回执

照抄命令；**判据与字段一律查附录 A.6 那张表**（本节不重复门表）。

```python
# ① 单件 / 集合的网格健康（boundary / nonmanifold / degenerate / loose / self-intersections / normals）
blender_op(op="audit_mesh", args={"scope": "COL_Geo"})
# ② 出厂门：连通 + 包络（★ 装配口径；只有单件时请只用 ①）
blender_op(op="audit_gate", args={"scope": "COL_Geo", "envelope": [x0, y0, z0, x1, y1, z1]})
# ③ 穿模 / 干涉（逐对；设计上允许的隐藏交叠要白名单化）
blender_op(op="audit_interference", args={"a": "GEO-rungear", "b": "GEO-hull"})
# ④ 全场景初筛（★ 交付验收必须显式开自交检查：默认不跑 ⇒ state=degraded，拿不到 pass）
blender_op(op="audit_scene", args={"summary_only": True, "top_k": 10, "self_intersect": True})
```

> ★ **`audit_scene` 的自交开关（当前版本 实测）**：它按性能契约**默认 `self_intersect=false`**（便宜初筛），
> 这时无论场景多干净，回执都是 `state=degraded` + `clean=false` + `warn: "DEGRADED ≠ 通过"` +
> `hint: "要完整结论请用 self_intersect=true 重跑"` —— **"跳过检查"不许读成"没问题"**。
> ⇒ **交付/验收口径一律传 `self_intersect=true`**（代价按面数走）；只看"哪几个最脏"的日常初筛可以不开，
> 但那时**不能**把回执当门。

**验收回执模板 + 三条硬纪律见 §0.5.5**（含 `.blend` md5 与 `fingerprint.digest` 的写法）。

**三条口径（实测，别混）**：
1. `audit_mesh` 读**未求值的 `ob.data`** —— 未 apply 的修改器不算数（带 Mirror 的半个件报基础网格的 `verts=4 / boundary_edges=4`）；
   装配级的 `audit_connectivity` / `audit_gate` / `audit_measure` / `audit_interference` 走**求值网格**（Boolean 未 Apply 也算数）。要拿 `audit_mesh` 判"改完没有"，先 apply 掉相关修改器。
2. `ok=false` / `analyzed=false` / `state="degraded"` **都不是通过** —— 那是"没跑"或"没分析完"，不能读成"没问题"。
3. **`clean=false` 有两种成因**：`state=fail`（确有缺陷，看 `totals` 里非 0 的计数字段）或 `state=degraded`（没查完/判不出来：自交被跳过或抛异常、`normals_state=unknown`、逐壳分析超面数上限）。拿到 `clean=false` **先读 `state`**，再决定"改几何"还是"补查"。

## 回执契约

本页任务结束时按这个形状回：

1. **清单**：`asm_manifest` 报出的件数、md5、接口帧、allow 列表各来自哪里（文件路径或回执字段名）。
2. **分类计数**：`asm_scan` 的七类各自件数，每类点名一个代表件；`unresolved` 不许合并进 `hidden_ok`。
3. **修复**：`asm_repair` 的 policy、动了哪些件、位移矢量；高风险动作（布尔 / 缩放 / 删除）单列并标「待人工确认」。
4. **门**：`asm_gate` 的 `verdict` 与 `export_allowed`；`degraded` 不等于通过，必须写明缺的是自交检查还是包络检查。
