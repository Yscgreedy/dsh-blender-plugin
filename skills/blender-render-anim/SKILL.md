---
name: blender-render-anim
description: 渲染与动画的实测口径（§A.6.5 全段）：取景必须逐帧投影自检而不是用包围盒估算、爆炸图 / 分解动画的位置与顺序、长活（>2 min）必须可打断、渲染耗时先测 3 帧再排期、视频低帧率渲染 + 光流插值、Blender 5.2+ action slot 与 channelbag API 变更、渲染 / 动画的验收回执。触发词：渲染、出图、采样、噪点、镜头、取景、贴边、构图、动画、关键帧、爆炸图、分解动画、转台、长活、耗时、插值、光流、action slot、channelbag、5.2 API、渲染崩溃。
compatibility: Blender 5.x（实测 5.3）+ dsh-blender-plugin v3.3.1；工具面 / family / op 的计数口径以主技能 blender-modeling 为唯一来源
license: MIT（同 blender-modeling；来源与许可见 ../blender-modeling/NOTICE.md）
---

# 渲染、镜头与长活

> 本页由主技能 [`blender-modeling`](../blender-modeling/SKILL.md) 拆出（v3.3.1 · 技能分片）。**章节号保留原编号**（§0.6 / §A.6 / Recipe 5.3 等），跨页引用照旧可读；文中 `references/xxx.md` 一律相对 `skills/blender-modeling/references/` 解析。全局语义（工具面、GUI/无头、单位、证据链、铁律、回执读法）见主技能。

### A.6.5 渲染 / 动画 / 长活（★ v7 新增，按《QBZ-191 全程分解视频》实测补）

> §0–§3 与附录 A.4–A.6 管的是**形状对不对**；这一节管**画面对不对、活跑不跑得完**。
> 两者的失败模式完全不同，而且渲染阶段的坑**更隐蔽**：
> 几何错了 `audit_mesh` 会红；**取景错了它只会安静地给你一张切边的图**。

### A.6.5.1 取景：不许用包围盒估算，必须逐帧投影自检 ★本节最高价值

**实测事故（QBZ-191 爆炸图，返工 2 轮）**：

| 症状 | 根因 |
|---|---|
| 4 张爆炸图全部切边 | 拿轴对齐 AABB 的 `dx/dy/dz` 估相机距离 —— **3/4 视角的投影范围与这三个数无关** |
| 取景差 **2.2 倍** | 改了 `obj.location` 却没刷依赖图 ⇒ `bounds_all()` 读到**爆炸前**的矩阵（按 949 mm 取景，实际 2129 mm） |
| 迭代发散到 `dist=6.1e15` | 手动解的**居中项符号写反**（该加不是减） |
| 同样发散 | 顶点抽样是**米**、包围盒是**毫米**，两者混算 |

**通则一：相机距离/视点一律按"投影后"的画面范围解，不按 AABB 解。**

```python
def cam_basis(direction):                       # d = 目标->相机；fwd = -d
    d = Vector(direction).normalized(); fwd = -d
    up = Vector((0, 0, 1))
    if abs(fwd.dot(up)) > 0.995: up = Vector((0, 1, 0))
    Z = -fwd
    Y = (up - Z * up.dot(Z)).normalized()
    X = Y.cross(Z).normalized()
    return d, fwd, X, Y, Z

def fit_view(bb, direction, lens=70, res=(1920, 1080), margin=1.18, points=None, iters=40):
    d, fwd, X, Y, Z = cam_basis(direction)
    tan_h = (36.0 / 2) / lens                                     # sensor 36mm
    tan_v = tan_h * (res[1] / float(res[0]))
    pts = points or [Vector((x, y, z)) for x in (bb[0], bb[1])
                     for y in (bb[2], bb[3]) for z in (bb[4], bb[5])]
    look = Vector(((bb[0]+bb[1])/2, (bb[2]+bb[3])/2, (bb[4]+bb[5])/2))
    dist = max(bb[1]-bb[0], bb[3]-bb[2], bb[5]-bb[4]) * 1.8 + 1.0
    target = 1.0 / margin
    for _ in range(iters):
        C = look + d * dist
        k, nx, ny, behind = 0.0, [], [], False
        for P in pts:
            V = P - C; dep = V.dot(fwd)                            # 沿视线正方向的深度
            if dep <= 1e-6: behind = True; break
            ax = V.dot(X) / (dep * tan_h); ay = V.dot(Y) / (dep * tan_v)
            nx.append(ax); ny.append(ay); k = max(k, abs(ax), abs(ay))
        if behind: dist *= 1.8; continue                           # 角点跑到相机后面
        dist *= (k / target) ** 0.85                               # nx,ny ∝ 1/dist
        cxm = (min(nx)+max(nx))/2; cym = (min(ny)+max(ny))/2
        look = look + X*(cxm*dist*tan_h) + Y*(cym*dist*tan_v)      # ★符号：加，不是减
        if k <= target*1.002 and abs(cxm) < 0.004 and abs(cym) < 0.004: break
    return dist, (look.x, look.y, look.z)
```

**通则二：摆好相机之后必须验，验的是"投影"，不是"看着差不多"。**

```python
# 逐帧取景自检：max NDC 必须 <= 1.0（=1.0 就是贴边）
sc.frame_set(f); bpy.context.view_layer.update()        # ★不刷依赖图 = 读到旧矩阵
mw = cam.matrix_world; C = mw.translation
X = mw.col[0].to_3d().normalized(); Y = mw.col[1].to_3d().normalized()
fwd = -mw.col[2].to_3d().normalized()
tan_h = (36.0/2)/cam.data.lens; tan_v = tan_h*(RES[1]/float(RES[0]))
for o in objs:
    for v in [o.data.vertices[i] for i in range(0, len(o.data.vertices), 14)]:   # ★步长=14，与 fit_view 同口径
        V = (o.matrix_world @ v.co) - C; dep = V.dot(fwd)
        assert dep > 1e-4, "角点跑到相机后面"
        worst = max(worst, abs(V.dot(X)/(dep*tan_h)), abs(V.dot(Y)/(dep*tan_v)))
assert worst <= 1.0, "切边：worst NDC=%.3f" % worst
```

> ⚠ **抽样密度必须与 `fit_view` 一致**。我第一次自检只取每件 20 个点，测出 `0.737`，
> 而真实值是 `0.847` —— **自检本身在骗我**。自检比被检对象松，等于没检。
>
> **实测口径**：静帧验收 `worst <= 1.0`；成片留白 `margin 1.12–1.24`（对应 `worst ≈ 0.80–0.89`）。

**通则三：单位先统一。** `kit.bounds_all()` 回 **mm**，`matrix_world @ v.co` 是 **m** —— 混算就得到 `dist=6.1e15`。
任何"顶点 / 包围盒"混用处先 `* 1000`。

### A.6.5.2 爆炸图 / 分解动画：位置、幅度、地板、顺序

- **改了 `obj.location` 之后必须 `bpy.context.view_layer.update()`**，否则 `matrix_world` 还是旧的
  （附录 A.6.5.1 事故 2 的根因）。对"每帧算包围盒"的动画尤其致命。
- **幅度先定"总跨度"，再按比例分配每件位移**，不要逐件手调。目标 **≈1.4–1.6 倍物体长度**；
  实测 2.2 倍（2129 mm vs 946 mm 枪长）时零件**小如星点**，统一缩放 0.42 → 1445×904 mm 才读得出骨架。
- **地板会吃掉整个画面**：分解件下坠到摄影棚地板以下（实测 Z 到 −1146 mm）。
  分解 / 内构镜头一律 `hide_render = True` 收起地板，用渐变世界当背景。
- **必须有一个"基准件"不动**，给观众参照系（我是上机匣）。
- **波次表里"具体名必须排在泛化名前"**：`bolt_carrier` / `bolt_cam_pin` / `bolt_catch` 都要排在 `bolt` 之前，
  否则 `bolt` 会把它们全吃掉。同理 `buffer_tube` 必须在 `buffer` 前、`trigger_guard` 在 `trigger` 前。
- **收尾必须打印未匹配清单**，`UNMATCHED []` 才算全件编排到了（否则会有件默默不动）。
- **缓动**：机械感用 **ease-out**（`1-(1-u)**2.4`），分 8 段采样打关键帧，比默认 Bezier 更像"脱开"。

### A.6.5.3 长活（>2 min）：默认必须能被打断 ★

**实测**：10 分钟渲染期间后端重启 ⇒ `blender_job(action="wait")` 回 `Error: terminated`，
作业变 `stale：pid 已不存在`。**这是常态，不是异常。**

**规范（每条都省过时间）**：
1. 输出按**帧号命名**落到固定 `outdir`（`seq_0001.png`）；
2. 出图前 `if os.path.exists(p) and not FORCE: continue` —— **存在即跳过**；
3. 提供 `--force` 重来。**"可续跑"是长活的第一属性，不是优化项** ——
   实测 301 帧的视频补渲 1 帧用 **6 秒**，而不是重跑 10 分钟；
4. 每 N 帧 print 进度 + **实测 s/帧 + ETA**；ETA 用**已渲帧数**算，不要用循环序号算（续跑时后者会骗你）；
5. **草稿与终稿必须分目录**：否则"存在即跳过"会把 480p 草稿当成 1080p 成品帧；
6. **作业句柄归属要认清**：`blender_job(action="submit")` 回 **job id**，用 `blender_job(action="wait"|"collect")` 收；
   拿它去 DSH 的 `job_output` 会回 `unknown job`（两套注册表）。

### A.6.5.4 渲染耗时：先测 3 帧，再排期

**实测模型**（Cycles/OptiX + 降噪，138 件 / 191k 面，全件每帧都在动，RTX 4060 Laptop）：

| 分辨率 | 采样 | 秒/帧 |
|---|---|---|
| 1920×1080 | 64 | 1.78 |
| 1920×1080 | 128 | 2.00 |
| 1920×1080 | 256 | 2.50 |
| 1920×1080 | 320 | 2.45 |
| 3840×2160 | 320 | 9.71 |

**关键结论：一帧里约 60% 是固定开销**（场景求值 + BVH 重建 + 降噪 + PNG 写盘）。
所以 **"降采样省钱"几乎无效**（320 → 64 只省 30%），**真正的杠杆是帧数 = 时长 × 帧率**；
分辨率接近像素数线性（4K ≈ 3.8 × 1080p）。**排期前先花 1 分钟渲 3 帧实测，不要套用别人的数字。**

⚠ **`use_persistent_data` 在 Blender 5.2 挂在 `scene.render`，不在 `scene.cycles`。**
包在 `try/except` 里会**静默失败**（我连续失败 **26 次**才发现）——
**任何 setter 都不许静默失败，必须回读校验**（这是附录 A.6 "静默空产出必须失败" 的同一条纪律）：

```python
sc.render.use_persistent_data = True
assert sc.render.use_persistent_data is True, "没生效：属性可能在别的对象上"
```

### A.6.5.5 视频：低帧率渲染 + 光流插值（省 3 倍，但必须先量帧间位移）

**判据不是"我觉得能动"，是"每帧位移多少像素"**：

```
px_per_frame = 单件总行程_mm / (时长_s × 渲染帧率) ÷ (画面宽_mm / 画面宽_px)
< 30 px/帧  ⇒ 光流插值基本无损
> 80 px/帧  ⇒ 开始撕裂 / 重影
```

实测（1080p，画面宽 ≈1450 mm 映射 1920 px）：最猛的件 **17 px/帧** ⇒ 10 fps 渲、30 fps 出，安全。

**必须做真值对照才算验收**：让渲染器把**"插值帧对应的真实时间轴帧"单独渲出来**当 ground truth，逐像素比。

| 对比 | PSNR |
|---|---|
| 源帧直通（验证链路无损） | **51.6 dB** |
| **插值帧 vs 真值** | **40.1 / 40.4 dB** |
| 编码后解码帧 vs 源 PNG | 43.0 dB |

残余误差集中在**高频边缘的亚像素混叠**（导轨齿、防滑纹）；**调大搜索窗口无改善**（40.13 → 40.20 dB）
⇒ **这是低帧率采样的固有代价，不是参数问题，别再去调参**。3× 放大目视不可辨。

```bash
# 单镜头连续运动用 scd=none，别让场景切换检测误判成剪辑点
ffmpeg -start_number 1 -framerate 10 -i seq_%04d.png \
  -vf "minterpolate=fps=30:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1:scd=none" \
  -fps_mode cfr -frames:v 900 -c:v libx264 -preset slow -crf 15 -pix_fmt yuv420p out.mp4
```
> ⚠ ffmpeg 7：`-vsync vfr` 与 `-r` 冲突（报 `One of -r/-fpsmax was specified together a non-CFR`），改 `-fps_mode cfr`。
> ⚠ 时间轴要多留 3 帧，否则 30 fps 输出差 2 帧凑不满 30.000 s。

### A.6.5.6 Blender 5.2 API 变更（实测，会直接报错）

| 症状 | 原因 | 改法 |
|---|---|---|
| `'Action' object has no attribute 'fcurves'` | 5.2 改 layered / slotted action | **能遍历，只是换了入口** → 见下方 A.6.5.6a（别退回手工采样） |
| `bpy_prop_collection[slice]: slice steps not supported` | `vertices[::n]` 不支持步长切片 | `[o.data.vertices[i] for i in range(0, n, step)]` |
| `CyclesRenderSettings has no attribute 'use_persistent_data'` | 属性移到 `scene.render` | 见附录 A.6.5.4 |
| `Scene.frame_set()` expected int, not float | 帧号必须整数 | `int(1 + round(t * fps))` |
| GUI 里 `open_mainfile` 后见空网格 | 用的是"用户当前视口" | 传 `from=` / `look_at=` 走自定义视角 |
| `module 'dsh_rt_kernel' has no attribute 'dsh_audit_api'` | 该模块**没被 preload 进内核** | `blender_job(action="submit", kind="headless", headless={preload:"audit", ...})`；或查已加载：`K.dsh_kit.kapi("audit")`（找不到会列出可用模块名） |
| `'Scene' object has no attribute 'node_tree'` | **5.0 起合成器改成节点组**（`scene.node_tree` 被移除） | `ng = bpy.data.node_groups.new("Comp","CompositorNodeTree"); scene.compositing_node_group = ng`；先 `ng.interface.new_socket(name="Image", in_out='OUTPUT', socket_type='NodeSocketColor')`，输出用 **`NodeGroupOutput`**（`CompositorNodeComposite` 已不存在） |
| `AttributeError: type ... is read-only` / `glare_type` 无效 | 5.x 把 Glare 的 **Type/Quality 变成 MENU 输入插座**，参数也进了 inputs | `gl.inputs['Type'].default_value = 'Fog Glow'`、`gl.inputs['Quality'].default_value = 'High'`、`gl.inputs['Threshold'] / ['Size'] / ['Strength']`；不要写 `gl.glare_type` / `gl.threshold` |
| `Error: Node type CompositorNodeMixRGB undefined`（同理 `CompositorNodeMath` / `CompositorNodeComposite`） | 5.x 合成器删掉了旧 Mix/Math/Composite | 合成器树里**改用着色器节点**：`ShaderNodeMix` / `ShaderNodeMath` / `ShaderNodeValToRGB` 仍可 `nodes.new`；叠加用 `CompositorNodeAlphaOver`，调色用 `CompositorNodeColorBalance` / `CompositorNodeCurveRGB` |
| `'CyclesMaterialSettings' object has no attribute 'displacement_method'` | 5.2 把它挪到 Material 本体 | `mat.displacement_method = 'BUMP'`（**不是** `mat.cycles.displacement_method`）；透明混合用 `mat.surface_render_method = 'BLENDED'`（枚举只有 `DITHERED`/`BLENDED`） |
| 控制台每帧刷 `Shadow buffer full (3040 / 2048)`，且 `scene.eevee.shadow_pool_size='4096'` **静默无效** | 阴影池是**枚举**且上限就是 `'2048'`（2 GB） | ① `scene.eevee.shadow_pool_size='2048'`；② 主力是**减投影灯**：`light.use_shadow=False`（点光/面光都算），只留 2–4 盏；③ 大场景再降 `scene.eevee.shadow_resolution_scale`；④ 一行跑完用 `K.light_hygiene(apply=True)`（v2.6 起常驻） |

#### A.6.5.6a 分层动作（layered / slotted action）的正确遍历方式 ★

**结论：`action.fcurves` 原生不存在，但 fcurve 完全可遍历、可改插值、可新建通道。**
不要因为拿不到 `.fcurves` 就退回"手工按缓动采样打关键帧"——那是更差的办法
（帧数暴涨、丢 Bezier 手感、改不动已有动画）。**"逐帧烘焙"是导出需求，不是 API 限制**，两者别混为一谈。

**实测环境：Blender 5.2.2 LTS。**

> ⚠️ **先破除一个陷阱**：某些扩展会给 `Action` 装一个 `fcurves` 兼容垫片
> （实测 `mmd_tools` 的 `compat/action_compat.py` 就是，类名 `ActionGroupsCompatibility`）。
> 它**只暴露第一个 channelbag**（源码注释原文："Only the first channelbag is used"）。
> 所以 **`hasattr(action, "fcurves")` 不能用来判断"是不是 4.x"** —— 有它也不代表全量可用。
> 判版本请判结构：`len(getattr(action, "layers", []))` 或 `action.is_action_layered`。

##### 结构硬约束（决定了你只能怎么写）

实测（5.2.2）：`action.layers.new()` 建第二个 layer → `RuntimeError: An Action may not have more than one layer`；
`layer.strips.new()` 建第二个 strip → `RuntimeError: A layer may not have more than one strip`。

**1 action = 1 layer = 1 strip = N 个 channelbag（每个 slot 一个）。**
所以"遍历会重复拿到同名通道"这种担心**不成立**；真正的风险是**方向相反的**——把不同 slot 误当成重复。

##### 三种取 channelbag 的入口

```python
import bpy
from bpy_extras import anim_utils

arm  = bpy.data.objects['骨架']
ad   = arm.animation_data
act  = ad.action
slot = ad.action_slot            # ActionSlot；identifier 形如 'OB' + 对象名（如 'OBO1'）

# ① 按 slot 取（推荐：明确只处理"当前对象自己那条"）
cb = anim_utils.action_get_channelbag_for_slot(act, slot)
fcurves = list(cb.fcurves) if cb else []          # ★ cb 可能为 None，必须判空

# ② 从 animdata 取"已分配 slot"的 channelbag
cb = anim_utils.animdata_get_channelbag_for_assigned_slot(ad)
fcurves = list(cb.fcurves) if cb else []

# ③ 遍历所有 slot（会拿到**其它对象**的数据，只在确实要全量时用）
for layer in act.layers:
    for strip in layer.strips:
        for sl in act.slots:
            c = strip.channelbag(sl)
            if c:
                ...   # c 属于 sl 这个 slot，不是"重复"

# ④ 另一种操作：确保某条通道存在（必要时创建）
fc = act.fcurve_ensure_for_datablock(arm, 'pose.bones["腕.R"].rotation_euler', index=0)
```

**①② 返回的是"已分配 slot 那一个"channelbag；③ 返回"所有 slot 的并集"。**
**多 slot 时 ③ 天然比 ①② 多，它们不是"同一批" —— 别混用。**

##### 可直接抄的 helper

```python
def action_fcurves(action, slot=None):
    """取 action 的 fcurve。

    slot 给定 → 只取该 slot 的 channelbag（推荐，语义最明确）。
    slot 为 None → 取全部 slot 的并集（按对象身份去重，不会丢数据）。

    兼容：4.x 走 action.fcurves；5.x 走 layered channelbag。
    注意：不要用 getattr(action,"fcurves") 判版本——扩展可能装了只暴露
    第一个 channelbag 的兼容垫片。
    """
    if action is None:
        return []

    # 5.x 分层结构优先判（结构判定，不是属性判定）
    if getattr(action, "layers", None):
        out, seen = [], set()
        for layer in action.layers:
            for strip in layer.strips:
                targets = [slot] if slot is not None else action.slots
                for sl in targets:
                    try:
                        cb = strip.channelbag(sl)
                    except Exception:
                        continue
                    if not cb:
                        continue
                    for fc in cb.fcurves:
                        # 按对象身份去重：不同 slot 的同名通道是**不同数据**
                        key = fc.as_pointer()
                        if key not in seen:
                            seen.add(key)
                            out.append(fc)
        return out

    # 4.x 及更早
    try:
        return list(action.fcurves)
    except Exception:
        return []

# —— 用法 ——
ad = bpy.data.objects['骨架'].animation_data
# 只改"当前对象自己那条"（最常见、最安全）
for fc in action_fcurves(ad.action, ad.action_slot):
    for kp in fc.keyframe_points:
        kp.interpolation = 'LINEAR'

# 要处理这个 action 的全部 slot 时，才省略第二个参数
for fc in action_fcurves(ad.action):
    for kp in fc.keyframe_points:
        kp.interpolation = 'LINEAR'
```

> ★ **不要按 `(fc.data_path, fc.array_index)` 去重。**
> 实测反例：两个对象共用一个 action（2 个 slot），两者的
> `pose.bones["腕.R"].rotation_euler[0]` data_path 完全相同，但数据不同
> （实测 `[0, 0.6]` vs `[0, 1.1]`，`as_pointer()` 也不同）。
> 按 data_path 去重 → 6 条变 3 条，**静默丢掉另一个对象的一整份动画**，且不报错。
> 这正是"没报错当通过"的典型陷阱。

##### 实测边界（都验过，可以依赖）

| 情况 | 结果 |
|---|---|
| `action_get_channelbag_for_slot(act, None)` | 返回 `None`，**不抛异常** |
| 传别的 action 的 slot | 同样返回 `None`，不抛 |
| `animdata_get_channelbag_for_assigned_slot(None)` | 返回 `None` |
| 已分配 action 但**还没打关键帧** | `len(slots)==0`、`action_slot is None` → ①返回 `None`，**直接取 `.fcurves` 会 `AttributeError: 'NoneType'`** |
| `action.layers.new()` / `strips.new()` 建第二个 | `RuntimeError`（1 layer / 1 strip 是硬约束） |
| 改 `kp.interpolation` 是否真生效 | ✅ 求值验证：Bezier `0.156/0.5/0.844` vs Linear `0.25/0.5/0.75`（与解析值一致） |
| 改完要不要 `fc.update()` | 不需要，实测不调也正确求值 |
| `fcurve_ensure_for_datablock` 建通道 | ✅ 返回 `FCurve`；**前置条件：action 必须已分配给对象**，否则 `RuntimeError: Assign action ... before calling this function` |
| `pose_bone.animation_data` | ✅ 不存在，`AttributeError`；动画数据在 **armature object** 上 |
| `ActionSlot.identifier` | 形如 `'OB'+对象名`（`'OBO1'`），shape key 是 `'KE'+名`，**不是**固定 `'OBA'` |

##### 验收判据（别用"没报错"当通过）

```python
fcs = action_fcurves(ad.action, ad.action_slot)
assert fcs, "没拿到任何 fcurve"
n = sum(len(fc.keyframe_points) for fc in fcs)
print(f"fcurves={len(fcs)} keys={n}")
# 多 slot 时要额外核对：每个 slot 的数量与真值是否分别对得上，
# 不能只看总数——总数对得上也可能是"一个多一个少"凑出来的。
```

**5.2 合成器最小可跑片段（Fog Glow 泛光；照抄即可）**：

```python
import bpy
sc = bpy.context.scene
ng = bpy.data.node_groups.get("Comp") or bpy.data.node_groups.new("Comp", "CompositorNodeTree")
sc.compositing_node_group = ng          # 5.0+：不是 sc.node_tree
ng.nodes.clear()
ng.interface.new_socket(name="Image", in_out='OUTPUT', socket_type='NodeSocketColor')
rl = ng.nodes.new('CompositorNodeRLayers')
gl = ng.nodes.new('CompositorNodeGlare')
gl.inputs['Type'].default_value = 'Fog Glow'      # MENU 插座，不是 gl.glare_type
gl.inputs['Quality'].default_value = 'High'
gl.inputs['Threshold'].default_value = 1.0
gl.inputs['Size'].default_value = 8.0
gl.inputs['Strength'].default_value = 0.45
out = ng.nodes.new('NodeGroupOutput')             # 不是 CompositorNodeComposite
ng.links.new(rl.outputs['Image'], gl.inputs['Image'])
ng.links.new(gl.outputs['Image'], out.inputs['Image'])
sc.render.use_compositing = True
```
### A.6.5.7 渲染 / 动画的验收回执

```text
【渲染回执】<镜头名 / agent>   <ISO 时间>
  取景    worst NDC = 0.804（<=1.0）   抽样=每 14 顶点   相机关键点 = 21
  分辨率  1920x1080   采样 320   实测 2.02 s/帧   帧数 301   总耗时 605 s
  连续性  全件已编排 UNMATCHED=[]   基准件 = upper_receiver（不动）
  续跑    存在即跳过：本轮补渲 1 帧 / 6 s
  ⚠ 不确定项：<如实列>
```

## 回执契约

本页任务结束时按这个形状回：

1. **取景自检**：逐帧最大 NDC 与阈值（必须 ≤ 1.0），并点名最贴边的那一帧；包围盒估算不算证据。
2. **耗时**：3 帧实测均值 → 排期估算，写清分辨率 / 采样 / 设备 / 引擎。
3. **长活**：作业 `jobId`、是否可中断、中断方式（`job_kill` / `cancel`）；>2 min 不可中断的必须提前说明。
4. **成片**：路径、帧率、编码、光流插值开关与插值前后帧数。
