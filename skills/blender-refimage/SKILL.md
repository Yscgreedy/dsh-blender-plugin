---
name: blender-refimage
description: 把参考图变成可复算的尺寸与形体：img_digest → img_probe / measure → img_calib 的标定链、shapesolve 轮廓反推、blockout 白模与 Seedance 参考包（4 视图 + 转台 MP4）、visualreport_report 同机位 QC、读图纪律（决定 token 与效果），以及 Recipe 5.2 / 5.4 / 5.5 三条可照抄配方。触发词：参考图、三视图、量比例、量尺寸、px_per_mm、标定、轮廓反推、shapesolve、白模、blockout、转台、同机位、对比图、像不像、读图。
compatibility: Blender 5.x（实测 5.3）+ dsh-blender-plugin v3.3.1；工具面 / family / op 的计数口径以主技能 blender-modeling 为唯一来源
license: MIT（同 blender-modeling；来源与许可见 ../blender-modeling/NOTICE.md）
---

# 参考图驱动的形体还原

> 本页由主技能 [`blender-modeling`](../blender-modeling/SKILL.md) 拆出（v3.3.1 · 技能分片）。**章节号保留原编号**（§0.6 / §A.6 / Recipe 5.3 等），跨页引用照旧可读；文中 `references/xxx.md` 一律相对 `skills/blender-modeling/references/` 解析。全局语义（工具面、GUI/无头、单位、证据链、铁律、回执读法）见主技能。

## 0.6 参考图驱动的形体还原（“像不像”的关键）

### 0.6.1 先量，再建：img_digest → img_probe/measure → img_calib

1) **img_digest**：给参考图路径，拿原生分辨率 bbox、轮廓、直线、圆孔、对称轴、角点、可读性、原生裁剪与标注图。
   **标定也在这里做**：`known_len={mm, p1_px:[x,y], p2_px:[x,y]}`（标尺两端点或已知边长）→ 回 `px_per_mm`；不给 `known_len` ⇒ `verdict=needs_scale`、所有 mm 字段为 null，绝不猜。
2) **img_probe**：按需量像素，`op=scan_y`/`scan_x`（某高度宽度）、`circle`/`holes`（圆孔）、`distance`（两点）、`profile`（灰度剖面）；局部放大用 `img_crop`。
3) **img_measure**：把像素换算成 mm 并与期望值比（`targets`/`pairs` 每条给 `p1_px`/`p2_px`、`feature:"bbox_w"` 或 `px`，可选 `expect_mm`/`tol_mm`）。**它不做标定**：`px_per_mm` 显式传，拿不到就回 `needs_scale`。
4) **img_calib**：多视图标定，求每视 px_per_mm 与跨视图尺度；单应只校正取点那个平面，跨深度误差按 Δz/(D+Δz) 估算。
5) 标定后把所有尺寸写进 spec；没有标定的图只能做比例参考，不能写“宽 2000 mm”。

### 0.6.2 轮廓反推：shapesolve

参数化形体（盒体/支架/车壳基础体）可按参考图轮廓反推尺寸：
- 输入：setup 代码（定义 apply(p)）、参数区间、views（ref/from/look_at/ortho_scale）；
- 原理：正交解析投影 + numpy 三角形光栅化，不渲染、不依赖 GUI/timers；
- 输出：best/逐视 IoU/敏感性（strong/weak/unidentifiable）/可复现脚本；
- 边界：只比轮廓并集；ortho_scale 是绝对对齐，写错会整体判错；参考图必须同相机参数生成。
- 拟合结果必须用**另一条通路**复核（blockout 渲染 + visualreport 或直接量尺寸），不能拿训练目标当验收。

### 0.6.3 白模与参考包：blockout

- blockout_base：声明式 parts（prim/size_mm/at_mm/rot）→ 低模 + 3 视图 + GLB；默认 Workbench、单白材质、mm/锚点。
- blockout_batch：批量 N 件，适合给视频模型做基础白模。
- blockout_refsheet：前/侧/顶正交 + iso 透视 4 视图 + 2x2 拼图 + refsheet.json（units/bbox/forward_axis/camera/fps）+ 可选内嵌转台；给 Seedance 这类视频模型做参考包。
- blockout_turntable：绕 Z 轴 orbit，Blender 内置 FFMPEG 出 MP4/H264；MP4 无 alpha；没有 FFMPEG 构建时回退 PNG 序列并标 degraded。
- 白模不是高模：细节仍走 shape/vehicle/human/sculpt 等现有通路；白模只负责形体比例与镜头参考。

### 0.6.4 同机位验收：visualreport_report

- 输入：ref + render（或 views）、可选 px_per_mm、targets、ref_box_px/render_box_px；
- 输出：verdict（pass/fail/degraded）、IoU/Dice/missing/extra/boundary、top_defects（bbox/面积/位置 mm）、缺陷 crop、fix_hint；
- 前提：同机位、同分辨率、同裁切；不同机位/引擎的分数不可直接比；
- 照片参考需先抠背景（掩膜是前景启发式）；px_per_mm 缺失时 mm 字段为 null。
- **IoU 只是单视轮廓的必要条件，不是“整体像不像”**；必须配合尺寸/接口/装配门。

### 0.6.5 读图纪律（决定 token 与效果）

- **档位只认固定枚举**：`aspect` + `max_size` = 1:1 544/768/1024/1280 · 4:3 640/960/1280 · 16:9 1024/1152/1280（camera 视点是 544/768/1024/1280）。先取该比例最小档看整体（1:1 544 = 296k px），有疑点再升档或换 `viewpoint="custom"` 近摄局部；默认 16:9 + 1024 = 1024×576 ≈ 590k px。
- **每张图先装进供应商预算**：单图面积 ≤ `image.maxPixels`（默认 1,690,000 = 1300×1300）**且**长边 ≤ `image.maxEdge`（1300）。超了供应商静默重采样，精度按 `px_per_mm × scale` 缩水（`scale = min(sqrt(max_px/px), max_edge/长边)`）；回执的 `budget{px,max_px,max_edge,fits,scale,effective_edge}` 就是这段账，`fits=false` 时照回执最后一行给的建议档位换档。
- **拼图默认 auto：用满预算**。`tile` 省略时 `montage` 把每格长到上限（受源图长边**中位数**约束，回执 `budget.source_edge` 可见）：4 视角 2×2 约 **630 px**（1.66M，比 420 px 的 3+1 多 50% 线性分辨率）、6 格约 425、12–16 格被长边闸压到 ~310–320。装不下才缩 tile（最多到请求值 70%）、再不行拆 `<out>.partN.png`。判据是**面积 + 长边**，不是总宽（12 格 2.22M / 16 格 3.32M 都会被供应商压到 0.85×/0.69×）。
- 同一画面 hash 相同 = 没变，不要重复看。
- 看图前先想“我要验证哪个数字/哪个缺陷”，否则看了等于没看。
- 发现缺陷先定位（bbox/center/方向），再改；改完同机位复看 + 数字门复跑。

### Recipe 5.2 参考图 → 尺寸 → 白模 → 验收

    # 1) 先量：不给 known_len 就是 needs_scale —— 这一趟只为拿像素坐标/轮廓，不猜 mm
    blender_op(op="img_digest", args={path:"ref.png"})
    # 2) 标定：拿第 1 趟的像素坐标当标尺两端点，带 known_len 重跑 → provenance.px_per_mm
    blender_op(op="img_digest", args={path:"ref.png",
      known_len:{mm:100, p1_px:[100,80], p2_px:[420,80]}})
    # 3) 换算：img_measure 用 px_per_mm 把像素变 mm（标定不在它这步）
    blender_op(op="img_measure", args={path:"ref.png", px_per_mm:<img_digest 回的 provenance.px_per_mm>,
      targets:[{key:"torso_w", p1_px:[100,80], p2_px:[420,80], expect_mm:300, tol_pct:2}]})
    # 4) 白模（mm 口径；先冻结 spec）
    blender_op(op="blockout_base", args={
      name:"robot",
      parts:[{id:"torso", prim:"box", size_mm:[300,180,420], at_mm:[0,0,900]}],
      render:{views:"auto3", res:[512,512]},
      export:{glb:"D:/out/robot.glb"}
    })
    # 5) 同机位像不像（同相机/同分辨率）
    blender_op(op="visualreport_report", args={
      ref:"ref.png", render:"render.png", px_per_mm:0.16
    })

注意：IoU 只是单视轮廓的必要条件；还要用尺寸/接口/装配门交叉验证。以上 op 需要 ready 的 GUI 会话；纯后台跑用 blender_job(action="submit", kind="headless") 提交等价脚本，产物按 job id 收。

### Recipe 5.4 Seedance 参考包（4 视图 + 转台 MP4）

    blender_op(op="blockout_refsheet", args={
      objects:["robot_torso","robot_arm"],
      out_dir:"D:/Blender/robot/ref",
      name:"robot", views:["front","side","top","iso"], res:[768,768],
      turntable:{frames:120, fps:24, elev_deg:15}
    })
    # 只要转台 MP4
    blender_op(op="blockout_turntable", args={
      objects:["robot_torso"], out_dir:"D:/Blender/robot/ref",
      name:"robot", frames:120, fps:24, res:[512,512]
    })

产物：4 PNG + 2x2 拼图 + refsheet.json（units/bbox/forward_axis/fps）+ 可选 MP4。MP4 无 alpha；无 FFMPEG 构建回退 PNG 序列并标 degraded。白模是参考包，不是高模。

### Recipe 5.5 轮廓反推（shapesolve）与复核

    blender_op(op="shapesolve_solve", args={
      setup:"def apply(p): ...",
      params:[{name:"width",min:0.5,max:2.0,init:1.0}],
      views:[{ref:"front.png", from:[0,-5,1], look_at:[0,0,1], ortho_scale:3.0}],
      iterations:200, budget_ms:10000
    })

复核：best 参数写回几何 → blockout/渲染 → visualreport 或 img_measure 量尺寸；不要拿拟合目标函数当验收。

## 回执契约

本页任务结束时按这个形状回：

1. **量测来源**：每个 mm 数字的来源（标尺两端点 / 已知边长 / `img_calib` 的拟合残差）；没有标定就只能报「像素比例」，不许把像素当毫米。
2. **轮廓误差**：`shapesolve` 的视图数、coverage、逐视最大投影偏差与阈值；哪一视最差要单独点名。
3. **同机位对比**：`visualreport_report` 的 `verdict`、IoU、最大轮廓偏差；`degraded` 要写清降级的是哪一项。
4. **参考包**：4 视图 / 转台 MP4 的路径与帧数，以及参考图本身是否被写进 `00_REFERENCE` 类目录。
