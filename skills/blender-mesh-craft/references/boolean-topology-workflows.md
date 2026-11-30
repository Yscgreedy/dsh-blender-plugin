# 布尔与拓扑手术参考（geo_boolean / hole_cut / slots_cut / 自并集）

> 本页是 `blender-mesh-craft` 的专属参考（解析路径 `skills/blender-mesh-craft/references/boolean-topology-workflows.md`），
> 把主技能 §A.5「修改器栈序」里那条 `布尔开孔` 和 §A.5.1「删除内部面」扩成可执行步骤。
> 全局语义（工具面、GUI/无头、单位、证据链）在 `blender-modeling`；坑一～坑六在 `blender-mesh-craft` 本页。
>
> **实测环境**：Blender 5.3.0 / Windows，`blender.exe -b --factory-startup --python <probe>` 一次性脚本，空场景（`read_factory_settings(use_empty=True)`）。
> 标记：✅ = 本页实测（数字在图/回执里）；◐ = 读实现或 catalog 得来；⚠ = 静态推断未实测。

---

## 1. 先问：这一步到底该不该布尔

布尔是**拓扑手术**，不是造形手段。动手前逐条过：

| 问题 | 该布尔 | 别布尔 |
|---|---|---|
| 真的需要「一个网格」吗？ | 要打印/要传一个水密实体/要 UV 与材质连续 | 只是渲染看不出缝 → **隐藏交叠**（坑二①），交叠量写进 spec |
| 两件材质相同吗？ | 相同（并集后才不会丢材质分界） | 不同 → 并成一体就丢分界；分件保留或先分材质槽 |
| 主体本身干净吗？ | `audit_mesh` 的 `self_intersections=0`、`nonmanifold_edges=0` | join 出来的重叠壳、多原语硬拼的躯体 → 先 §6 自并集或 `fix_repair`，**别直接下刀**（§4 实测会出空网格） |
| 后面还要细分吗？ | 布尔放在细分**之后**，或布尔后先三角化/四边化 | 布尔后直接 SubSurf → n-gon 出尖刺（§A.5 症状表） |
| 是在做「装配正确」吗？ | —— | 布尔什么都不证明：`volume_mm3` / `faces` / `pair_count` **都不是强度或连接合格证**（坑二②） |

---

## 2. 工具面（先查表，再写代码）

| 要做的事 | 用 | 关键参数 | 回执看什么 |
|---|---|---|---|
| 单刀差分/并/交 | `geo_boolean` | `target`, `cutter`, `op`(DIFFERENCE/UNION/INTERSECT), `solver`(默认 `EXACT`), `delete_cutter`(默认 true), `verify`(默认 true) | `mesh_stats`(改后) / `mesh_stats_before` / `rollback` |
| 批量圆孔（一次布尔） | `geo_hole_cut` | `holes=[{center,axis:"X\|Y\|Z",r,length}] ` 或 `[(p0,p1,r)]` | 同上；切具已合成一个网格（◐ `geo.py` `hole_cut` → `_merge`） |
| 批量方槽（一次布尔） | `geo_slots_cut` | `slots=[((x0,x1),(y0,y1),(z0,z1))]` | 同上 |
| join 出来的重叠壳要变一体 | `bpy.ops.mesh.intersect_boolean`（EDIT + 全选） | `operation="UNION"`, `use_self=True` | 面数/埋面/非流形（§6） |
| 两个对象并集 | `geo_boolean(op="UNION")` | 同上 | 同上 |
| 布尔后的圆角 | `geo_bevel` | `width_mm`, `segments`, `angle_deg`(默认 40，按角度限定) | `mesh_stats` 前后 |
| 落地修改器/查数 | `geo_apply_mods` / `geo_mesh_stats` | — | `nonmanifold_edges`/`degenerate_faces`/`faces` |

**batch 判据**：一次布尔配**一把合成刀**。`geo_hole_cut`/`geo_slots_cut` 已经把 N 个切具合成一个网格再切一次（◐ 实现如此），
手写时别循环调用 N 次布尔——N 次布尔 = N 次拓扑重写，碎片和退化面按次数累积。

---

## 3. solver 口径（★ 老教程在这里会把你带进沟里）

`geo_boolean` 落的是 `Boolean` 修改器 + 求值器烘焙（◐ `geo.py` `boolean()` → `apply_mods()`；`apply_mods` 用
`evaluated_get(depsgraph).to_mesh()`，**不是** `bpy.ops.object.modifier_apply`）。

✅ 5.3 实测枚举：`bpy.types.BooleanModifier.bl_rna.properties["solver"].enum_items` = **`('FLOAT', 'EXACT', 'MANIFOLD')`**。

| 你写的 | 5.3 实际发生 |
|---|---|
| `solver="EXACT"` | 正常；新修改器的默认值就是 `EXACT` ✅ |
| `solver="FAST"` | **枚举不存在**：赋值抛 `enum "FAST" not found in ('FLOAT','EXACT','MANIFOLD')` ✅；而 `geo_boolean` 里 `m.solver = solver` 包在 `try/except` 里（◐），异常被吞 → **静默留在默认 EXACT**。写 `FAST` 不是"用快速求解器"，是"写了等于没写" |
| `solver="MANIFOLD"` | 5.3 新求解器；干净主体上可用，自交主体上**也能出结果** ✅（§4） |
| `solver="FLOAT"` | 枚举里有，精度/水密性口径未实测 ⚠；交付件请留在 `EXACT`/`MANIFOLD` |
| `use_self` / `use_hole_tolerant` | `geo_boolean` **不设**这两个开关（◐），默认 False；对自交输入要自己开（bpy 级建修改器）或换求解器/先修 |

---

## 4. 两类输入：干净主体 vs 自交主体（★ 本页最贵的实测）

「自交主体」= 多个互相穿插的原语 `join` 成一个网格（**join 不 weld**；catalog 记的现场数据：一根杆 join 到头部、顶底面共面，实测 32 处自交）。

✅ 实测矩阵（2m 立方体 / 两个 2m 立方体沿 X 重叠 1m 后 join；刀 = Ø0.6 圆柱贯穿 Z）：

| 输入 | 操作 | 结果 | 判读 |
|---|---|---|---|
| 干净立方体 8V/6F | EXACT DIFFERENCE | **72V/40F**，4 个 n-gon（最大 **29 边**），nonmanifold 0，bbox 不变 | 正常；n-gon 是布尔的产品，不是缺陷 |
| 两壳 join 16V/12F（埋面 2 张） | EXACT DIFFERENCE（刀穿重叠区） | **0V/0F —— 对象直接变空** | 静默灾难：不报错、`ok` 仍为 true |
| 同上 | EXACT + `use_self=True` | 84V/48F，bbox 保持 | 可用，但要显式开 |
| 同上 | `MANIFOLD` | 130V/71F，bbox 保持 | 可用 |
| 同上，刀只在第二个壳内（x=1.6） | EXACT DIFFERENCE | 80V/46F，bbox 保持 | **同一个自交主体，换个刀位就"没事"** → 别拿上次没炸推广 |
| 同上，刀完全在体外（x=3.0） | EXACT DIFFERENCE | 不变 16V/12F | 空刀不改，别当"成功了" |
| 同上 + `use_hole_tolerant=True` | EXACT | 仍 **0F** | 这个开关救不了自交主体 |

**为什么守卫不一定救你**（◐ `geo.py` `boolean()` + ✅ bound_box 实测）：
守卫判据是「结果包围盒是否仍落在应有范围内」（DIFFERENCE 不超出 target / INTERSECT 不超出公共盒 / UNION 不超出两者之并），
越界抛 `RuntimeError`（原因码 `difference_grew_beyond_target` / `intersect_outside_common` / `union_beyond_both`）。
但**空网格的 `bound_box` 退化为对象原点**（8 个角全 `(0,0,0)` ✅），原点通常就落在 target 盒内 → 守卫给 `pass`。
⇒ **守卫不判"结果是不是空了"；`mesh_stats.faces == 0` 必须自己看。**

**下刀前的 30 秒判定**（二选一，都要落在回执里）：

```python
# ① 插件口径：自交 = 真缺陷
blender_op(op="audit_mesh", args={"objects": ["HEAD"], "self_intersect": True, "summary_only": True})
# 读 totals.self_intersections / self_intersections_state / state

# ② 直方口径：join 出来的重叠壳，埋面数（射线从面心沿外法线打，命中 = 被别的几何挡住）
import bpy, bmesh
from mathutils.bvhtree import BVHTree

def buried_faces(obj, eps=1e-5):
    bm = bmesh.new(); bm.from_mesh(obj.data)
    bvh = BVHTree.FromBMesh(bm)
    hit = [f for f in bm.faces
           if bvh.ray_cast(f.calc_center_median() + f.normal * eps, f.normal, 1e6)[2] is not None]
    bm.free()
    return hit            # 两个重叠立方体 join ⇒ 2 张 ✅
```

---

## 5. 工作流 A：单件开孔 / 开槽

1. **spec 先定数**：孔位、孔径、刀长、"孔到边的余量"。余量是**设计输入**，从 spec 逐条抄；本技能不给任何通用倍数/最小值。
2. **刀要贯穿**：cutter 沿孔轴比工件两端各长出一段；共面/齐平的刀等于没切（✅ 实测：1×1 平面与立方体顶面共面做 DIFFERENCE → 没开孔，面 6→8，多出 1 个 8 边 n-gon、bbox 不变）。
3. **下刀**：
   ```
   blender_op(op="geo_cyl",    args={name:"CUT", p0:[x,y,z0], p1:[x,y,z1], r:3.0})    # 单位口径按 args.unit
   blender_op(op="geo_boolean", args={target:"HEAD", cutter:"CUT", op:"DIFFERENCE", solver:"EXACT"})
   ```
   批量孔直接 `geo_hole_cut(holes=[{center,axis:"Z",r:3.0,length:40}, ...])`，一个回执。
4. **先快照**：破坏性 op 回执带 `rollback="snapshot_required"`（◐ `geo_impl/units.py` `_DESTRUCTIVE_OPS` 含 `boolean/hole_cut/slots_cut/join/apply_mods`）。
   动刀前落一档：`blender_session(action="txn", op="snapshot", label="pre-bool")`。
5. **当场对账**：`mesh_stats.faces > 0`、`mesh_stats_before` 与改后不同（没变 = 刀没相交）、`warnings` 里有没有 `sub_mm_feature`（<1 mm 的孔径/圆角在粗 scale_length 下不可信）。
6. **验收**：`audit_mesh(objects=["HEAD"], self_intersect=True)` → `verdict`（§9）。
7. **要圆角**：`geo_bevel(width_mm=..., segments=..., angle_deg=40)`，倒完再复检一次（面数会变，按回执对账）。

---

## 6. 工作流 B：join 出来的重叠壳（"内部面"的正解）

✅ 实测基线：两个 2m 立方体（重叠 1m）join → 16V/**12F**、nonmanifold 0、射线法**埋面 2 张**。

| 做法 | 实测/口径 | 结论 |
|---|---|---|
| `delete_loose` | 删 **0 张面**（§A.5.1 原文，本页复验同口径） | 它只清孤立点/边 |
| `mesh.select_interior_faces()` | **先 deselect 再跑：选中 0 张** ✅（不 deselect 时它是在已选集合上追加，读到"12 张"是假象） | 对"两壳互穿"无效 |
| 选中埋面手删（老做法） | 壳被捅开 → 落下开边（§A.5.1 实测 8 条） | 反面 |
| **自并集**（同对象）：EDIT + `select_all(SELECT)` + `bpy.ops.mesh.intersect_boolean(operation="UNION", use_self=True)` | ✅ headless `{'FINISHED'}` 且真改几何：16V/12F → **16V/14F**，埋面 **0**，nonmanifold 0，bbox 不变 | **首选**（`mesh.intersect_boolean` 不是事件型算子，headless 可用，可补进坑四的口径） |
| 两对象并集：`geo_boolean(a, b, op="UNION")` | ✅ → 14F、nonmanifold 0、bbox 保持 | 两件还没 join 时用 |
| 求解器残留碎片 | `fix_repair`（`merge_doubles` + `dissolve_degenerate` + `delete_loose` + `recalc_normals`） | 修复回执 `ok=false` 表示"没修动"，别当成功 |

**判据**：自并集之后 `audit_mesh` 必须仍 `clean=true`（`boundary_edges=0` / `nonmanifold_edges=0` / `self_intersections=0`）。
只盯着"面数变少了"而不管开边，等于把穿模换成了破面。

---

## 7. 工作流 C：布尔坏了怎么查（按现象进，不按猜测进）

| 现象 | 判据（回执字段） | 根因 | 修法 |
|---|---|---|---|
| 对象**变空** | `mesh_stats.faces == 0` / `audit_mesh` 的 `empty=true` | 主体自交 + EXACT（✅ §4） | 单原语上切完再 join；或 `use_self=True`；或 `MANIFOLD`；或先 `fix_repair` |
| 包围盒**胀大**、结果像并集 | `RuntimeError: ...退化守卫拦下...`（`difference_grew_beyond_target`） | 同一根因（输入自交 / 求值器拿到脏输入） | 同上三条 |
| **没变** | `mesh_stats` 与 `mesh_stats_before` 相同 | 刀与工件不相交；刀共面/齐平；名字指错对象 | 刀加长贯穿；核对世界坐标 vs 局部坐标 |
| **破面/开边** | `audit_mesh` 的 `boundary_edges > 0` | 刀是开壳（平面、单面片、忘了封盖） | 刀必须闭合；平面先 Solidify 或改成实体 |
| **碎片/退化面** | `degenerate_faces > 0`、`islands` 变多 | 共面重叠、重复刀、N 次布尔累积 | 合成一把刀一次切；`fix_repair`；solver 留 `EXACT` |
| **法线翻** | `normals_state=fail`（逐壳） | 求值/镜像后绕向错（坑五） | `geo_recalc_normals` 后复检；任何"内部/外部"判据先验法线 |
| **n-gon 尖刺**（细分后） | 面数分布 + 图 | 布尔直接喂 SubSurf | 布尔放在细分之后，或布尔后三角化/四边化（§A.5 顺序表） |
| 圆角后出锯齿/塌边 | `mesh_stats` 前后对比 + 图 | 倒角落在 n-gon 的短边上 | 先清理拓扑再倒角；`geo_bevel` 用按角度限定（默认 40°） |

---

## 8. 布尔后的拓扑与修改器栈（接 §A.5）

- 布尔**保持非破坏到最后**（修改器留 live），导出/交付前再落地；本插件 `geo_boolean` 是"立即落地"的动词 —— 要非破坏就先别调它，用手建修改器，落地用 `geo_apply_mods`（求值器，headless 稳）。
- 顺序仍然按**目标**定（§A.5 表）：要"圆角被细分保留"→ 布尔 → Bevel → SubSurf；要"细分后的低模再切"→ SubSurf → 布尔。**改了顺序就重跑门**，别拿上一版的回执交差。
- 布尔产物的 n-gon 数不是缺陷指标（干净差分实测 4 个，最大 29 边 ✅）；真正的指标是 §9 的体检三态。

---

## 9. 验收与回执（这一节就是判据）

1. **写操作回执**（`geo_boolean`/`geo_hole_cut`/`geo_slots_cut`）：`ok` 只表示跑完了；看
   `mesh_stats`（**改后**）、`mesh_stats_before`、`units{mm_per_bu,scale_length,unit_mode}`、`warnings[]`、`rollback="snapshot_required"`。
2. **退化守卫**不在顶层回执里（◐）：读对象属性 `dsh_boolean_guard`（`{"op","guard":"pass|skipped","pre_nonmanifold_edges","pre_degenerate_faces"}`）
   或 `dsh.last_receipt`；`guard=skipped` 只在 `verify=False` 时出现，**skipped ≠ 通过**。
3. **网格体检**：`audit_mesh(objects=[...], self_intersect=True)`，读 `verdict`/`state`/`clean`/`totals`。
   `clean=true` 的口径是"**查完了而且没缺陷**"（◐ `audit_impl/mesh.py` `_mesh_summary_state`）；
   `self_intersect=false` 时结论只会是 `degraded`（回执自带 `hint` 让你补跑），**degraded 不当通过**。
   `empty=true` 是缺陷项（计 `fail`），这正是 §4 空网格的机器判据。
4. **交付**：布尔改过拓扑，交付前照旧走 `gate_preflight` / `gate_checkpoint` / `gate_deliver`（`blender-delivery`），本页不重复门表。

---

## 10. wrong → right 速查

| 以为是 | 实测/实现是 | 改成 |
|---|---|---|
| EXACT 对任何输入都稳 | 自交主体上直接 **0 面** ✅ | 单原语上切 / `use_self` / `MANIFOLD` / `fix_repair` |
| `solver="FAST"` 更快 | 5.3 无此枚举，异常被吞 → 仍是 EXACT ✅◐ | 只在 FLOAT/EXACT/MANIFOLD 里选；先读 enum |
| 布尔会顺带合并内部面 | 它只处理与刀相交的面，join 的埋面看不见 | §6 自并集 / UNION |
| `delete_loose` / `select_interior_faces` 能清内部面 | 0 面 / 0 张 ✅ | §6 |
| 刀齐平也能开孔 | 共面平面刀：面 6→8、1 个 8 边 n-gon，孔没开 ✅ | 刀贯穿两端 |
| 布尔后 nonmanifold=0 就是干净 | 还要 `self_intersections=0`、法线逐壳 pass、无退化面 | `audit_mesh` 三态 + `totals` |
| join = 合并成一体 | join 只并对象，不 weld；共面/穿插会留下埋面与自交（catalog 现场 32 处） | 自并集或 `geo_boolean(op="UNION")` |
| 布尔能替代装配复核 | 布尔只改拓扑；体积/面数/配对计数都不是强度或连接结论 | 装配仍走 `asm_*` / `audit_*`（坑二②） |

---

## 11. 证据

| 结论 | 来源 |
|---|---|
| solver 枚举、默认值、`FAST` 报错、n-gon/空网格/自并集/共面刀的全部数字 | ✅ 5.3.0 headless 一次性脚本（`blender -b --factory-startup --python`），本页改写时同步复算 |
| 守卫判据与原因码、`delete_cutter` 默认、批量刀合并、`apply_mods` 用求值器 | ◐ `runtime/py/geometry/geo.py` 的 `boolean()` / `hole_cut()` / `slots_cut()` / `apply_mods()` / `mesh_stats()` |
| `rollback="snapshot_required"`、破坏性 op 清单、`mesh_stats_before` | ◐ `runtime/py/geometry/geo_impl/units.py` |
| `clean` 三态口径、`self_intersect` 跳过 → degraded、`empty` 计 fail | ◐ `runtime/py/core/audit_impl/mesh.py` |
| `fix_repair` 的 actions 与"没修动就 ok=false" | ◐ `runtime/py/geometry/mesh_fix.py` |
| 破坏性 op 在未判别连接上被拦、`geo_*` 全名入清单 | ◐ `runtime/py/core/contract_impl/common.py`、`runtime/catalog/data.ts`（geo family key） |
