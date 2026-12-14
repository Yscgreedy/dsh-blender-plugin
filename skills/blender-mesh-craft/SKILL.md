---
name: blender-mesh-craft
description: 网格层面的手艺与踩坑包：工具选择矩阵（先查表再写代码）、曲面算法 surface_*（loft/sweep/patch → tessellate → validate → export）、六条必踩的坑（长轴语义 / 拼件接缝 / 收尖 / headless 的 bpy.ops 边界 / 法线方向 / 预览装置）、六条坑的分流办法、修改器栈序与症状表、「删除内部面」的正确做法、AI 常写错的 bpy 代码对照表。触发词：网格、拓扑、法线、穿模、接缝、收尖、倒角、布尔、修改器顺序、内部面、曲面、loft、sweep、patch、headless 报错、bpy.ops 不生效、AI 写错代码。
compatibility: Blender 5.x（实测 5.3）+ dsh-blender-plugin v3.3.1；工具面 / family / op 的计数口径以主技能 blender-modeling 为唯一来源
license: MIT（同 blender-modeling；来源与许可见 ../blender-modeling/NOTICE.md）
---

# 网格手艺与已知坑

> 本页由主技能 [`blender-modeling`](../blender-modeling/SKILL.md) 拆出（v3.3.1 · 技能分片）。**章节号保留原编号**（§0.6 / §A.6 / Recipe 5.3 等），跨页引用照旧可读；文中 `references/xxx.md` 一律相对 `skills/blender-modeling/references/` 解析。全局语义（工具面、GUI/无头、单位、证据链、铁律、回执读法）见主技能。

## 本页参考文件

| 文件 | 解析路径 | 什么时候读 |
|---|---|---|
| `references/boolean-topology-workflows.md` | `skills/blender-mesh-craft/references/`（本页专属） | 布尔/开孔/开槽、join 后要清内部面、布尔结果变空 / bbox 胀大 / 破面时；含 5.3 实测的 solver 枚举（`FLOAT/EXACT/MANIFOLD`）、自交主体的空网格失败、自并集正解 |

### 0.7.1 曲面算法（surface_*）—— 有曲率、要可复现的形体

适合：截面放样（瓶身/罩壳/机身段）、沿路径扫掠（管/梁/裙边）、四边补片（过渡面）。
不适合：基本体/分面硬表面（用 bmesh/geo+Bevel）、有机雕刻（sculpt_*）、需要 G2/CAD 偏置（需 OCCT）。

链路四步，全程 mm、可复现：

    surface_loft(sections=[{z_mm, points_mm:[[x,y]...]}], degree, continuity, closed, tessellation)
      → surface_tessellate(spec_or_object=<spec>)        # 拿网格对象名
      → surface_validate(spec_or_object=<object>)        # 读 verdict：pass / fail / degraded
      → surface_export(spec_or_object=<object>, out_dir=..., name=...)   # 出 GLB

硬规则：
- fail 不静默成 pass；degraded 是「没测成」，不等于通过；
- 开放曲面（patch）厚度 n/a，不是 fail；
- 先量参考图（img_*）再写 sections，不要凭感觉写 mm；
- 曲率/厚度是离散近似；交付前仍要过 gate_*（三态）；
- M3 fit / M5 blend+offset 是纯 numpy 近似（quality=approximate）：fit 看 residual_mm，offset 看 self_intersections/verdict，blend 不保证相切；稳健 BRep 圆角/偏置仍需 OCCT。

细节与限制：references/曲面算法.md。

## 3. 工具选择矩阵（先查这张表，再写代码）

| 任务 | 第一选择（插件架构） | 第二选择（仅当无 op） | 验收 |
|---|---|---|---|
| 基本体/白模 | blockout_base/batch | bmesh.ops.create_* | bbox + 3 视图 + audit_mesh |
| 参数化截面/放样 | shape_plan/shape_sections/shape_loft | bmesh 放样 | shape_fit IoU + 尺寸 |
| 车辆外壳 | vehicle_package → vehicle_base → clear_check | shape_* | clear_check + visualreport |
| 人形/头型 | human_* / face_* | sculpt + 参考图 | 比例/特征线/visualreport |
| 有机/雕刻 | sculpt_scan/setup/apply | bmesh 位移 | audit_mesh + 图 |
| 硬表面分面 | 基本体 + bevel/crease_lines | bmesh inset/extrude | 面感图 + audit_mesh |
| 光滑硬表面 | Bevel + Subdivision（修改器） | bmesh 细分 | 面感图 + 法线 |
| 布尔开孔/切割 | geo.boolean / K.dsh_geo_api | bpy.ops boolean | audit_mesh + 干涉 |
| 阵列/重复件 | generator_* / Array | bmesh 复制 | 计数/节距/bbox |
| 管路/线缆/轨道 | sweep_analyze → sweep_build | 曲线+bevel | 弯折半径 + audit_mesh |
| 参考图量尺寸 | img_digest → probe/measure/calib | numpy 读像素 | 标定误差 + 复算 |
| 轮廓反推 | shapesolve_solve | 手工量点 | 换通路复核 |
| 网格修复 | audit_mesh → fix_repair | bmesh 清理 | 修复前后计数 |
| 编辑模式改拓扑 | geo_extrude / geo_inset / geo_bevel_edges / geo_loopcut / geo_knife_cut / geo_bridge_loops | bpy.ops.mesh.*（需编辑模式） | mesh_stats_before/after + audit_mesh |
| 布尔后四边化 | fix_quads（去退化面 → 有限溶解 → tris_to_quads，同调用复检）· 单步 fix_tris_to_quads | bpy.ops.mesh.tris_to_quads / limited dissolve | 回执里的 audit_state=pass |
| UV/材质 | uv_* / material_* | bpy.ops uv | uv_stats + 材质检查 |
| 装配 | asm_manifest → scan → repair → gate | 手工对齐 | asm_gate verdict |
| 视觉 QC | visualreport_report / qc_compare | 人眼看图 | 同机位 IoU + 缺陷 |
| 交付 | asm_export / deliver_export + gate_deliver | 手工导出 | manifest + md5 |
| 参数搜索 | blender_op(action="loop") | 手写网格搜索 | 换通路复核 |
| 动画/修改器验证 | blender_see(mode="sequence") | 固定机位采样 | hash 变化 + 图 |
| 缺陷评估 | eval_run | 自写用例 | capture_rate/baseline |

**判据**：能用第一选择就不用第二选择；第二选择必须在回执里写明“为什么不用插件 op”。

## 附录 A. 通用 Blender 深水参考（不是首选路径）

> 以下内容保留通用建模知识/数值门/渲染经验，供“catalog 里确实没有对应 op”时参考。
> **默认路径始终是 §1–§3 的架构规则 + §4–§5 的插件配方**；任何参考做法做完仍必须回到插件门（audit/asm/gate/visualreport）验收，不许自写判据。

### A.4. 六条必踩的坑

### A.4.1 六条坑怎么分流（P2-3：能机械判定的交给门，不能的写进 checklist）

| 坑 | 能不能机械判定 | 落在哪 |
|---|---|---|
| 坑五 **法线方向** | ✅ | **验收门**：`audit_mesh` 的 `normals_state`（`pass`/`fail`/`unknown`/`n/a`）+ `normals_shells[]`（逐壳）；⚠ 别只看总 `signed_volume`（大正向壳 + 小反向壳会抵消成正数），`closed=false` 时 `normals_outward=null`（**不是"没问题"**），`unknown` ⇒ 至少 `degraded`（别的缺陷同时在就是 `fail`），**任何情况都不给 pass** |
| 坑二 **浮块 / 悬空** | ✅ | **验收门**：`audit_connectivity` 的 `floaters[].{span_fraction, gap_mm, mesh_confirmed}` + **`gate.state`**（顶层没有 `state`）、`audit_snap_floaters`（默认只报告）、`audit_gate` 的 `state` |
| 坑二 **穿模 / 隐藏交叠** | ✅ | **验收门**：`audit_interference`（三态 + `volume_mm3`；`unresolved` = 判不了）、`audit_overlap`（`pair_count`；**贴合会给 ≥1**）、`audit_measure` 的 `pairs[].axis_overlap_mm`（**逐轴 AABB：仅当接口法线与世界轴一致且轴对齐盒对该几何适用时才作粗筛**；旋转接口沿接口局部坐标量真实表面，见坑二 ③） |
| 坑一 长轴 / 宽轴 / 薄轴语义 | ❌ 语义，机器判不了 | **写代码前 checklist** |
| 坑三 收尖压中线再合并 | ❌ | **写代码前 checklist** |
| 坑四 headless 的 ops 边界 | ⚠ 半（`changed` / `faces_delta` / CANCELLED 可机械判） | **写代码前 checklist + 回执自证** |
| 坑六 预览光照 / 材质 / 机位 | ⚠ 半（参数进 `lib/preview.py`；出图后看 `coverage_estimate` 与 `warning.frame_looks_empty`） | 装置默认值 + 门⑨ |

**写代码前 checklist（不可机械判定的三条，动手前逐条念一遍）**：

1. **长轴 / 宽轴 / 薄轴**：这个件哪个轴是长？哪个轴是"看得出形状"的宽面？相机在哪一侧？—— 先在注释里写下 `(长, 宽, 薄) = (局部?, 局部?, 局部?)` 再动手（坑一）。
2. **收尖**：要收尖的那一圈顶点，是不是**先压到中线（x=y=0）再 `remove_doubles`**？只按比例缩放一定得到平头（坑三）。
3. **headless ops**：这段脚本里有没有**事件型**算子（`mesh.knife_tool` / `mesh.loopcut_slide` / `mesh.bisect` / `view3d.*` / `render.opengl` / `ed.undo`）？有 ⇒ 改 bmesh/data API；普通 `mesh.bevel` / `mode_set` / `uv.*` / `object.convert` 可以直接用，但必须用回执的 `changed` / `faces_delta` 自证（坑四）。

**怎么验**：checklist 三条各自能在代码里指出对应的一行（轴注释 / 压中线那两行 / 没有 ops 调用）；
机械判定的三条则必须出现在交付回执里（回执形状见 `blender-delivery` §7）。

### 坑一：细长物体的"长轴 / 宽轴 / 薄轴"语义

任何细长或不对称的东西（剑刃、刀、瓶、木板、骨头、螺丝刀头），三个轴的**含义不同**：

- **长轴** = 长度（剑刃 78cm）
- **宽轴** = 宽面（剑刃 4.5cm，是"能看出是把剑"的那个面）
- **薄轴** = 截面厚度（剑刃 0.8cm，也就是刃口方向）

**永远让宽轴朝向英雄镜头的相机。** 从薄轴看过去的剑，渲染出来就是一根细棍。

| 物体 | 局部 X | 局部 Y | 局部 Z |
|---|---|---|---|
| 剑刃 | 薄 0.8cm | 宽 4.5cm | 长 78cm（竖直） |
| 刀刃 | 薄 | 宽 | 长（水平） |
| 木板 | 薄 | 宽 | 长 |
| 瓶子 | 对称（半径） | 对称（半径） | 长（高度） |

建完记得**旋转物体**让宽面朝向相机（相机在 -Y 方向时，把刀刃绕 Z 转 90 度，局部 Y 宽轴就朝向世界 X，宽面可见）。

### 坑二：拼件接缝——可视拼接与真实连接是两回事（★ 全场最高价值的一条）

多部件拼装（剑 = 刃 + 护手 + 柄 + 柄头；坦克 = 车体 + 炮塔 + 悬挂 + 裙板）时，**面贴面**即使数值上接触，渲染也会有可见的缝；不同形状之间（圆柱柄插进方块护手）更明显。
展示模型的做法是**隐藏交叠**：让两件在不可见处互相压进去一点，缝就没了。

> ★ **纠正一条被写死的通则**：老版本把"拼件互相插入 **5–15mm**"当硬规则；v4/v5 把它换成"`1–2×` 接口特征尺寸"，
> 但**那仍是规范性的固定倍数/下限**。**v6 撤回全部这类通则**：本技能不再给任何通用倍数、百分比或下限。

**① 展示层（本技能负责的那部分）：隐藏交叠 + 按 spec 复核**

- 拼接可以在**不改变可见轮廓、不捅穿薄壳**的前提下选择**隐藏交叠**（把交叠埋在较大件内部或不可见面之间）；
- **交叠量由本项目的 spec 明文规定**（`spec.py` 接口表逐条写自己的值）；**没有通则**，spec 没写就回去问规格，别自己发明一个数；
- 装配后按 spec 复核三件事：交叠量（`audit_measure`）、浮空（`audit_connectivity`）、真互穿（`audit_interference`）。

**② 真实连接不由可视脚本裁定**

一件东西**能不能承载、抗扭、抗弯、装不装得上**，由**设计配合（配合与公差）、适用标准、承载工况、制造工艺（壁厚 / 拔模 / 打印方向）与运动间隙**共同规定 —— 这些都是要人给的设计输入。
**本技能的几何脚本只回答"叠没叠、浮没浮、穿没穿"，不能给结构强度结论**：`volume_mm3` / `pair_count` / `axis_overlap_mm` 都不是强度或连接合格证。

**③ 怎么用 `audit_measure` 判交叠（★ 它有口径坑）**

`pairs[].axis_overlap_mm` 是**逐轴 AABB 重叠**，回执自带 `note: "bbox 级（不是三角级）"`。

- **只有"接口法线与某根世界轴一致、且轴对齐盒这个近似对这种几何适用"时，逐轴 AABB 才能当粗筛**；此时读**接口法线那一根轴**的值 —— 不是取最大、也不是求和；
- **旋转 / 斜置接口不能这么读**：接口法线不与世界轴对齐时，"挑一根世界轴"量到的是**盒子的重叠**，不是接口处的深度。必须**沿真实接口的局部坐标**去**量测真实表面**（在接口局部坐标系里取截面 / 量真实三角面），或改用真三角级证据；
- 读法示例（示例只演示"怎么读 AABB"，**不构成任何深度标准**）：Ø6 轴入毂若接口轴与 z 一致、回执给 `{x:6, y:6, z:6}`，z 的 6 是盒级重叠；3mm 薄板搭接给 `{x:180, y:200, z:1.5}` —— x/y 那 180/200 是**板本身有多大**，跟交叠无关；只看单个数或取最大值必然得出错误结论；
- **AABB 相交 ≠ 真的有交叠**：全内含的 10mm 浮块同样给 `overlap_bbox=true`、三轴各 10mm。所以交叠复核必须**与浮空门并跑**（`audit_connectivity` / `audit_gate`）；
- 要**真三角级**穿透证据用 `audit_interference` 的 `volume_mm3` / `audit_overlap` 的 `pair_count`；
  注意 `audit_overlap` 是"真三角-三角相交"，但**共面且互相覆盖的面不报**（插件回执原文），共面贴合要看 `contact_probe`。

**④ 圆润件开平滑着色**：`bpy.data.polygons[].use_smooth = True`（headless 稳）或 GUI 里 `bpy.ops.object.shade_smooth()`。平面着色的圆柱能看出每一段棱面；方块类硬表面保持平面着色（Blender 5.x 已移除 `Mesh.use_auto_smooth`，用修改器式平滑或逐面标记）。

> 实测（500 对象 / 7 agent）：**装配质量几乎全靠这一条**。悬挂臂穿模、驱动轮盖悬空、挡泥板浮空 193mm —— 都是靠"隐藏交叠 + 装配后按 spec 复检"抓出来并收敛的。
> 并行建模时把它写进**团队协议 + 接口表**（§0.5.3，每条接口写自己的 `overlap_mm` 与它在 spec 里的出处）。

想要**真正无缝**（高质量渲染）时，把同材质的件 Boolean Union 成一个网格——但仅限材质相同。

### 坑三：收尖不能只靠缩放

把顶部顶点缩到接近 0 会得到"凿子一样的平头"。正确做法是**把顶点压到中线再合并**：

```python
import bpy, bmesh
obj = bpy.data.objects['GEO-blade']
bpy.context.view_layer.objects.active = obj
bpy.ops.object.mode_set(mode='EDIT')

bm = bmesh.from_edit_mesh(obj.data)
bm.verts.ensure_lookup_table()
max_z = max(v.co.z for v in bm.verts)
top_verts = [v for v in bm.verts if abs(v.co.z - max_z) < 0.001]
for v in top_verts:
    v.co.x = 0.0
    v.co.y = 0.0
bmesh.update_edit_mesh(obj.data)

bpy.ops.mesh.select_all(action='DESELECT')
for v in top_verts:
    v.select = True
bmesh.update_edit_mesh(obj.data)
bpy.ops.mesh.remove_doubles(threshold=0.001)   # 少了这步就是退化拓扑的"假尖"
bpy.ops.object.mode_set(mode='OBJECT')
print(f"tapered:{obj.name}")
```

### 坑四：headless 的 bpy.ops 边界（5.3 实测口径，★ 别躲错东西）

老版本写"headless 慎用 bpy.ops"，**这个口径已经过时**。5.3 的 `blender.exe -b --factory-startup` 有
**虚拟 window/screen**（`ctx={area:null, screen:"Layout", window:true}`），所以：

| 类别 | 5.3 headless 实测 | 怎么用 |
|---|---|---|
| `primitive_*_add` / `object.modifier_apply` | ✅ 稳 | 直接用 |
| `object.mode_set` / `mesh.bevel` / `mesh.remove_doubles` / `uv.smart_project` / `object.convert` | ✅ FINISHED 且**真生效**（实测 faces 6→54、UV 层建立、204 面转 mesh） | 直接用；对象设为 active + 需要时进 EDIT |
| `mesh.knife_tool` | ❌ `poll() failed` | 改 bmesh（`bmesh.ops.bisect_plane` / 自写刀路） |
| `mesh.loopcut_slide` / `mesh.bisect` | ❌ 回 `{'CANCELLED'}`，几何不变、**不抛异常** | 改 bmesh（`bmesh.ops.subdivide_edges` / `bisect_plane`） |
| `view3d.*` / `render.opengl` / 后台 `ed.undo` | ❌ 不可用 | GUI 通道或 `blender_job(action="submit", kind="render")` |

**纪律（比"禁用 ops"更硬）**：

1. 每次 ops 之后读回执的 `changed` / `faces_delta` / `cancelled_ops`；
   `CANCELLED` 一律 `ok:false`（插件侧已降级），别把"跑过"当"改好"。
2. 空选择下 `mesh.bevel` 会 FINISHED 但面数不变（6→6）→ 回执 `changed=false`，同样 `ok:false`。
3. EDIT 模式里读 `len(mesh.polygons)` 是旧值；用 `bmesh.from_edit_mesh(me)` 或先回 OBJECT 模式。
4. `uv.unwrap` 的失败只印在 stdout（`Unwrap failed to solve`）→ 回执现在会把它升成 `uv_failed` 失败。

替代写法（**不是必须，只在事件型算子/批量清理时用**）：

```python
# 平坦/平滑着色：直接改面属性，不碰 ops
for p in obj.data.polygons:
    p.use_smooth = False        # 或 True

# 法线一致化：bmesh 版（等价 normals_make_consistent）
import bmesh
bm = bmesh.new(); bm.from_mesh(obj.data)
bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
bm.to_mesh(obj.data); bm.free(); obj.data.update()
```

判据从"有没有 ops"改成"**回执有没有数字证明几何真的变了**"：同一段脚本在 headless 与 GUI 都应给出相同的
`faces_delta`；只有事件型算子的 `CANCELLED` / `poll` 才是环境差异。

### 坑五：法线方向是一切"穿模 / 内含"判据的前提（★ 会给出反向结论）

任何形如 `(p − loc) · n < 0 → "在内部"` 的判据（点在内侧、件插进主体多深、面是否朝外），
**都假设法线朝外**。法线朝内时结论会**整体反号**。

实测：车体侧板外表面法线朝内 → 审计把"贴在外壁上的支架"误报成"深入车体 150mm"。
这类错误最坑的地方是**它看起来像几何错了**，于是你去改几何，越改越乱。

**纪律**：

1. 做任何穿模 / 内含判定**之前**，先验法线：
```python
import bmesh, mathutils
def normal_health(obj, probe_point=None):
    """返回 (是否一致朝外, 有符号体积)。有符号体积 < 0 = 整体法线朝内。"""
    bm = bmesh.new(); bm.from_mesh(obj.data)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    vol = 0.0
    for f in bm.faces:
        a, b, c = [v.co for v in f.verts]
        vol += a.dot(b.cross(c)) / 6.0
    bm.free()
    return (vol > 0), vol
```
   （闭合网格的有符号体积 < 0 ⇒ 整体朝内 ⇒ 先 recalc 再判。）
   ⚠ **这只是"单体单壳"的快检**：一个对象里可以有多块互不相连的壳，`bm.calc_volume(signed=True)` 把它们**相加**——
   大正向壳（+8）+ 分离的小反向壳（−1）总和仍是 +7 > 0 ⇒ 反向的那块被吞掉。多壳件交给 `audit_mesh`
   （当前版本 起**逐连通壳**判：`normals_state` ∈ `pass`/`fail`/`unknown`/`n/a`，明细在 `normals_shells[]`，含逐壳 `state`/`signed_volume`/`nested`）。
2. 装配层**统一兜底**一次 recalc（法线门见 `blender-assembly` A.6 ④），别指望每个 builder 都记得。
3. 判据写在报告里时要带**法线前提**："在法线朝外的前提下，X 深入 Y 12mm"。
4. 双向确认：同一对件用 `audit_interference` 与 `audit_measure` 各跑一遍，结论相反就先查法线。
5. **`unknown` 不许当 pass**（当前版本 的逐壳判据）：

   | `normals_state` | 含义 | 处置 |
   |---|---|---|
   | `pass` | 每个壳都"可确证是独立实体"且朝外；合法嵌套空腔标 `nested` 豁免（负体积不误报） | 记入回执 |
   | `fail` | 至少一个**非嵌套**壳闭合、绕向一致、`signed_volume < 0` | 先 recalc 再复检 |
   | `unknown` | 判不出来：壳的 AABB 相交但无法确证嵌套/空腔（互穿、部分重叠、重合副本）、闭合/绕向/体积不可判、或（显式设了上限时）面数超过逐壳分析上限 | **不给 pass**：无其它缺陷时 `state=degraded`，同时有缺陷（如互穿被抓成自交）时 `state=fail` ⇒ **补查**（`normals_reason` 给原因；大网格可用 env `DSH_SHELL_MAX_FACES` 放宽），**不要**下"没问题"结论 |
   | `n/a` | 网格未闭合（`closed=false`），"整体朝向"无意义 | 先闭合，或对有意的开口件只按口部法线单独核对 |

### 坑六：给 agent 用的预览装置，默认必须看得清几何突变

实测（三个组员都抱怨过）：白材质 + 白背景的预览图**"白对白"**，板缝、焊缝、分块全看不见，
panel 级根本没法 QC —— 最后是组员自己改成"**灰材质 + 单侧强太阳**"才看清。

**默认就该这么配**（写进你的 `lib/preview.py`，而不是每次临时调）：

- 材质：中性灰（`Base Color ≈ 0.18`、`Roughness ≈ 0.6`、`Metallic = 0`），**不要纯白**；
- 光照：**单侧强太阳**（斜 45°，`angle ≈ 1–3°` 的硬阴影）+ 很弱的环境光 —— 硬阴影能把 1–2mm 的台阶照出来；
- 背景：中灰或渐变，别用纯白 / 纯黑（前者吃掉高光，后者吃掉暗部）；
- 零件级 QC：用 `mode="parts_color"` 逐部件配色 + 图例，比"整体一个灰"更容易发现"少了一块 / 装反了"；
- **每次至少两个机位**：一个"英雄机位"（像不像）+ 一个"斜 45° 检查位"（缝、浮空、穿模）。

判据：**如果一张图看不出板缝在哪，这张图就不能作为 QC 证据**。

### A.5. 修改器栈序与症状表

> ★ **纠正一条被写死的"固定链"**：老版本让人"背下来"这一串 ——
> `Mirror → Array → Solidify → Bevel → Subdivision Surface →（需要时 Boolean）`。
> **不存在这样一条通用顺序。** 修改器栈是一个**按目标函数排序的求值链**：同一个基础网格，
> 只换两三条的顺序，**拓扑和尺寸都会变**。实测（Blender 5.2.2，同一个 1m 立方体）：

| 顺序 | verts / faces | bbox 最长边 |
|---|---|---|
| Bevel(0.2/2 段) → SubSurf(2) | **866 / 864** | **0.9904 m** |
| SubSurf(2) → Bevel(0.2/2 段) | **98 / 96** | **0.8395 m** |
| Solidify(0.03) → Bevel(0.05/2 段)（平面） | **56 / 54** | — |
| Bevel(0.05/2 段) → Solidify(0.03)（平面） | **8 / 6** | — |

两边的结果**都对**，取决于你要的是"圆角被细分保留"还是"细分后的低模再被倒圆"；
`bbox` 差 **15%** 说明这不只是面数问题。⇒ 顺序靠**目标**决定，不靠背。

**怎么定顺序**：从目标反推，逐条问"这一步要吃上一步的什么"。

| 目标 | 顺序（相对） | 为什么（设计意图） |
|---|---|---|
| 镜像件要浑然一体 | **Mirror 在前**，Bevel / SubSurf 在后 | 让镜像缝先焊成连续面，再统一倒角/细分；反过来缝处会被当成自由边处理 |
| 重复阵列的每个单元各自带倒角 | **Bevel 在前**，Array 在后 | 后级只复制前级的结果；反了则倒角作用在"整排"的接缝上 |
| 薄壳（钣金/壳体）要边缘圆润 | **Solidify 在前**，Bevel 在后 | 先有厚度才有"实心边"可倒；实测反着放倒角基本被吃掉（54 面 → 6 面） |
| 光滑曲面但要保棱 | **Bevel 在前**，SubSurf 在后 | 倒角提供支撑边，细分才不会把棱圆掉 |
| 分面硬表面（装甲板/军模） | **不要 SubSurf** | 细分会把棱边全部圆成"肥皂" → 小倒角 + 平坦着色 |
| 布尔开孔 | Boolean **尽量靠后**、导出前再 apply | 保持非破坏；布尔后的 n-gon 还会影响后续细分 |
| 拓扑定型后再镜像 | **apply Mirror 在改拓扑之前** | 拓扑一变，镜像缝的对齐就不保证 |

**顺序对不对，用回执判**（不是靠背）：`evaluated_get(depsgraph).to_mesh()` 取求值后的
`verts / faces / bbox`，与你要的目标对拍；再加附录 A.6 的数值门。**改了顺序就重跑一遍门。**

补充规则：布尔保持 live 到导出前；拓扑定型再 apply 镜像；**不要叠多层 subsurf 而没有支撑边**；应用缩放（Apply Scale）之后再布尔 / 导出。

| 症状 | 修法 |
|---|---|
| 一看就是默认方块 | 加 Bevel（0.02m / 3 段）+ SubSurf（**仅限光滑件**） |
| **装甲棱边被圆掉、像塑料玩具** | 这是分面件误用了 SubSurf → 删掉 SubSurf，改小倒角 + 平坦着色 |
| 圆形上出现夹点 | Bevel 要在 SubSurf **之前** |
| 渲染出黑面 | 重算法线（坑五）；先查有符号体积判断是不是整体朝内 |
| 布尔产生 n-gon | apply 布尔后跑 `fix_quads`（去退化面 → 有限溶解 → tris_to_quads，回执自带 audit 复检；只要单步就 `fix_tris_to_quads`），再 SubSurf |
| 对称破掉 | 用 Mirror 修改器，不要复制再翻转 |
| **网格里有看不见的内部面 / 埋在实体里的面** | ★ **不是 `Delete Loose`**（它只删"不属于任何面的点/边"，一个面都不删）→ 见下方专条 |
| 细分后发皱 / 塌陷 | 缺支撑边：加环切固定结构，别继续加细分层级 |
| 阵列首尾对不上（履带 / 链节） | `FIT_CURVE` 阵列给不了精确闭环节距 → 改参数化**销轴弦长**路径（`generator_*`） |
| headless 里 ops 报 poll 错或回 CANCELLED | 坑四：事件型算子（knife/loopcut/bisect）改 bmesh；普通 bevel/mode_set/uv 可用但要看 `changed` / `faces_delta` |

### A.5.1 「删除内部面」的正确做法（★ 老版本这里教错了）

老版本的症状表写"网格里有看不见的内部面 → Clean Up → **Delete Loose**"。**这是错的**：
`Delete Loose` 只删除**不属于任何面的顶点与边**，**一个面都不会删**。

**实测（Blender 5.2.2）**，两种内部面场景，Blender 自己打印的是一行 `Info`：

| 场景 | 内部面 | 跑 `delete_loose` 后 |
|---|---|---|
| 立方体里塞一张独立浮动四边形 | 1 张 | `Info: Removed: 482 vertices, 992 edges, **0 faces**` → 那张面还在 |
| 两个重叠立方体 join（每个壳各有一面埋进对方） | 2 张 | `Info: Removed: 0 vertices, 0 edges, **0 faces**` → 面数仍是 12 |

顺带否掉第二个常见误解：`bpy.ops.mesh.select_interior_faces()` **也不解决**这个问题 ——
上面那个 join 出来的重叠对，它选中 **0** 张面（它对"每条边都有 >2 个面用户"那类才有效）。

**正确做法（按成因分）**：

```python
import bpy, bmesh
from mathutils.bvhtree import BVHTree

def buried_faces(obj, eps=1e-5):
    """埋在实体内部的面：从面中心沿**外法线**打射线，命中 = 该面被别的几何挡住了。
    （clean cube -> 0；两个重叠立方体 join -> 恰好 2）"""
    bm = bmesh.new(); bm.from_mesh(obj.data)
    bvh = BVHTree.FromBMesh(bm)
    out = []
    for f in bm.faces:
        c = f.calc_center_median() + f.normal * eps
        loc, nor, idx, dist = bvh.ray_cast(c, f.normal, 1e6)
        if idx is not None:
            out.append(f)
    bm.free()
    return out
```

| 成因 | 正确处置 |
|---|---|
| **join / 复制出来的重叠壳体**（最常见） | **Boolean UNION**（或 `mesh.intersect` 的 Boolean）把两壳并成一个实体；**别用"选中再删"** —— 实测删掉埋面后留下 **8 条开边**（壳被捅开了），还得再补面 |
| Boolean 求解残留的碎片 | 换 `solver='EXACT'` 重跑，或 `fix_repair`（`merge_doubles` + `dissolve_degenerate` + `delete_loose` + `recalc_normals`）—— 注意这里的 `delete_loose` 干的是它**真正**该干的活（清孤立点/边） |
| 建模时手滑多做的内壁 | 用上面的 `buried_faces()` 找出来删，**删完必须补面或改走布尔**，并复检 `audit_mesh` 的 `boundary_edges` |
| 起因不明 | 先 `audit_mesh` 看 `self_intersections` / `nonmanifold_edges` / `boundary_edges` —— **`self_intersections` 才是"互相穿进对方"的机器判据** |

**判据**：删内部面之后 `audit_mesh` 必须仍是 `clean=true`（`boundary_edges=0` / `nonmanifold_edges=0`）。
只盯着"面数变少了"而不管开边，等于把穿模换成了破面。

## 回执契约

本页任务结束时按这个形状回：

1. **症状**：哪个对象、哪一步，期望值 vs 实测值（带数字），不要只说「不对」。
2. **命中的坑**：坑一到坑六哪一条；没命中就写「未定」并给出下一步实验，不要硬套。
3. **改法**：动了什么、为什么不是「把参数调大」；引用 `references/踩坑对照表.md` 里对应的 wrong/right 条目。
4. **验证**：`faces_delta`、法线一致性、bbox / 尺寸的前后对比；只看 `FINISHED` 不算验证。
