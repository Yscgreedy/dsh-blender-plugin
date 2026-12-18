# -*- coding: utf-8 -*-
from .common import *  # noqa: F401,F403

def img_scan(path, rois=None, invert=False, threshold=None, top_lines=5, sample_points=None):
    """只读：把参考图量成数字（轮廓 bbox / 长宽比 / 填充率 / 主轴角 / 主要直线角度 / 指定点取色）。"""
    arr, p = _load(path)
    h, w = arr.shape[0], arr.shape[1]
    m = _mask_of(arr, invert=invert, threshold=threshold)
    bb = _bbox(m)
    out = {"ok": True, "path": p, "size": [w, h], "foreground_pixels": int(m.sum()),
           "foreground_fraction": round(float(m.mean()), 4)}
    if float(m.mean()) > 0.95:
        out["mask_warning"] = ("前景占了 %.0f%% 的画面 —— 很可能没分出背景（照片请先抠图 rembg，或显式给 threshold）；"
                               "这种输入下的 bbox / 长宽比不可信" % (m.mean() * 100))
    if bb is None:
        out.update({"empty": True, "note": "没有分出前景 —— 照片类参考图请先抠背景（rembg），或显式给 threshold"})
        return _j(out)
    x, y, bw, bh = bb
    sub = m[y:y + bh, x:x + bw]
    # 主轴角（图像矩）
    ys, xs = np.nonzero(m)
    cx, cy = xs.mean(), ys.mean()
    vxx, vyy = ((xs - cx) ** 2).mean(), ((ys - cy) ** 2).mean()
    vxy = ((xs - cx) * (ys - cy)).mean()
    ang = 0.5 * math.atan2(2 * vxy, (vxx - vyy) + 1e-12)
    # 主要直线角度：梯度方向直方图（0–180°，峰值即主边方向）
    g = _gray(arr)
    gx = np.zeros_like(g); gy = np.zeros_like(g)
    gx[:, 1:-1] = g[:, 2:] - g[:, :-2]
    gy[1:-1, :] = g[2:, :] - g[:-2, :]
    mag = np.hypot(gx, gy) * m
    ori = (np.degrees(np.arctan2(gy, gx)) + 180.0) % 180.0
    hist, edges = np.histogram(ori, bins=36, range=(0, 180), weights=mag)
    tops = sorted(range(36), key=lambda i: -hist[i])[:max(1, int(top_lines))]
    out.update({
        "bbox": bb, "aspect_wh": round(bw / float(bh), 4), "fill_ratio": round(float(sub.mean()), 4),
        "centroid": [round(float(cx), 2), round(float(cy), 2)],
        "principal_axis_deg": round(math.degrees(ang), 2),
        "edge_orientation_top": [{"deg": int((edges[i] + edges[i + 1]) / 2), "weight": round(float(hist[i]), 1)} for i in tops],
        "note": "bbox 是像素；要毫米就先标定一条已知长度（给标尺或 sample_points 取两端点）",
    })
    # 逐列上下边界（站表原料：外表面还原用）——在 bbox 内按列采样，最多 512 列
    step_c = max(1, bw // 512)
    col_top, col_bot, col_w = [], [], []
    for c in range(0, bw, step_c):
        colm = m[y:y + bh, x + c]
        idxs = np.nonzero(colm)[0]
        if len(idxs) == 0:
            col_top.append(None); col_bot.append(None); col_w.append(0)
        else:
            col_top.append(int(idxs.min())); col_bot.append(int(idxs.max())); col_w.append(int(len(idxs)))
    out["col_top"] = col_top          # 相对 bbox 顶部的行号（None = 该列空）
    out["col_bottom"] = col_bot
    out["col_fill"] = col_w
    out["col_px_per_step"] = step_c
    # 每行前景宽度（人形/轮廓比例用）：在 bbox 内按行采样，最多 256 条
    step = max(1, bh // 256)
    out["row_profile"] = [int(sub[r].sum()) for r in range(0, bh, step)]
    if rois:
        rows = []
        for r in rois:
            rx, ry, rw, rh = [int(v) for v in (list(r) + [0, 0, 0, 0])[:4]]
            rm = m[max(0, ry):ry + rh, max(0, rx):rx + rw]
            rows.append({"roi": [rx, ry, rw, rh], "foreground_fraction": round(float(rm.mean()), 4) if rm.size else None,
                         "foreground_pixels": int(rm.sum())})
        out["rois"] = rows
    if sample_points:
        rows = []
        for pt in sample_points:
            px, py = int(pt[0]), int(pt[1])
            px = min(max(px, 0), w - 1); py = min(max(py, 0), h - 1)
            c = arr[py, px]
            rows.append({"point": [px, py], "rgba": [round(float(v), 4) for v in c],
                         "foreground": bool(m[py, px])})
        out["samples"] = rows
    return _j(out)


def img_crop(path, x, y, w, h, scale=2.0, out=None, label=None):
    """ROI 裁剪 + 上采样后落盘 —— "中央凹式看图"：一次只看一个区域，且尽量占满视觉编码器的输入。"""
    arr, p = _load(path)
    H, W = arr.shape[0], arr.shape[1]
    x, y, w, h = int(x), int(y), int(w), int(h)
    if w <= 0 or h <= 0:
        raise ValueError("w/h 必须 > 0")
    x0, y0 = max(0, x), max(0, y)
    x1, y1 = min(W, x + w), min(H, y + h)
    if x1 <= x0 or y1 <= y0:
        raise ValueError("ROI 完全在图外：图是 %dx%d" % (W, H))
    sub = arr[y0:y1, x0:x1]
    s = float(scale or 1.0)
    if s > 1.0:
        sh, sw = sub.shape[0], sub.shape[1]
        nh, nw = int(round(sh * s)), int(round(sw * s))
        yi = np.clip((np.arange(nh) / s).astype(int), 0, sh - 1)
        xi = np.clip((np.arange(nw) / s).astype(int), 0, sw - 1)
        sub = sub[yi][:, xi]                     # 最近邻：不引入插值假细节
    outp = out or (os.path.splitext(p)[0] + "_crop_%d_%d_%d_%d_x%s.png" % (x0, y0, x1 - x0, y1 - y0, str(s).replace(".", "p")))
    saved = _save(sub, outp)
    return _j({"ok": True, "source": p, "roi": [x0, y0, x1 - x0, y1 - y0], "scale": s,
               "out": saved, "out_size": [int(sub.shape[1]), int(sub.shape[0])], "label": label,
               "note": "把 out 路径交给看图工具；一次只看这一块，并带上明确问题（yes/no 或数字）"})


def img_annotate(path, lines=None, boxes=None, crosses=None, grid=None, out=None, thickness=2):
    """把量到的坐标/比例线/参考框**画回图**上 —— 让模型"读标注"而不是"猜形状"。
    颜色语义固定在回执 legend 里（图上看颜色、数字看回执）。"""
    arr, p = _load(path)
    H, W = arr.shape[0], arr.shape[1]
    out_arr = arr.copy()
    t = max(1, int(thickness))
    legend = []

    def put(x, y, color):
        if 0 <= x < W and 0 <= y < H:
            out_arr[y, x, 0:3] = color

    def hline(x0, x1, y, color):
        for x in range(max(0, int(x0)), min(W, int(x1))):
            for d in range(t):
                put(x, int(y) + d, color)

    def vline(x, y0, y1, color):
        for y in range(max(0, int(y0)), min(H, int(y1))):
            for d in range(t):
                put(int(x) + d, y, color)

    for i, ln in enumerate(lines or []):
        d = dict(ln)
        col = d.get("color") or ([1.0, 0.2, 0.2] if i % 3 == 0 else ([0.2, 1.0, 0.3] if i % 3 == 1 else [0.3, 0.5, 1.0]))
        x1, y1, x2, y2 = [float(d.get(k, 0)) for k in ("x1", "y1", "x2", "y2")]
        n = int(max(abs(x2 - x1), abs(y2 - y1))) + 1
        for k in range(n):
            xa = x1 + (x2 - x1) * k / max(1, n - 1)
            ya = y1 + (y2 - y1) * k / max(1, n - 1)
            put(int(round(xa)), int(round(ya)), col)
            for dd in range(1, t):
                put(int(round(xa)) + dd, int(round(ya)), col)
        legend.append({"kind": "line", "label": d.get("label"), "coords": [x1, y1, x2, y2],
                       "rgb": [round(float(c), 3) for c in col],
                       "length_px": round(math.hypot(x2 - x1, y2 - y1), 2)})
    for i, bx in enumerate(boxes or []):
        d = dict(bx)
        col = d.get("color") or [1.0, 0.85, 0.1]
        x, y, w, h = [float(d.get(k, 0)) for k in ("x", "y", "w", "h")]
        hline(x, x + w, y, col); hline(x, x + w, y + h, col)
        vline(x, y, y + h, col); vline(x + w, y, y + h, col)
        legend.append({"kind": "box", "label": d.get("label"), "box": [x, y, w, h],
                       "rgb": [round(float(c), 3) for c in col]})
    for i, cr in enumerate(crosses or []):
        d = dict(cr)
        col = d.get("color") or [1.0, 0.1, 1.0]
        x, y = float(d.get("x", 0)), float(d.get("y", 0))
        arm = float(d.get("arm", 8))
        hline(x - arm, x + arm, y, col); vline(x, y - arm, y + arm, col)
        legend.append({"kind": "cross", "label": d.get("label"), "at": [x, y], "rgb": [round(float(c), 3) for c in col]})
    if grid:
        gd = dict(grid) if isinstance(grid, dict) else {}
        step = int(gd.get("step") or max(8, min(W, H) // 10))
        col = [0.15, 0.85, 0.95]
        for x in range(0, W, step):
            for y in range(0, H, 2):
                put(x, y, col)
        for y in range(0, H, step):
            for x in range(0, W, 2):
                put(x, y, col)
        legend.append({"kind": "grid", "step_px": step, "rgb": col,
                       "note": "网格用于读数：格数×step 就是像素距离"})
    outp = out or (os.path.splitext(p)[0] + "_annot.png")
    saved = _save(out_arr, outp)
    return _j({"ok": True, "source": p, "out": saved, "size": [W, H], "legend": legend,
               "note": "图上看颜色、数字看 legend；比例线建议按参考图的已知尺寸放置"})


_DIFF_TILE_SIZE = 160
_DIFF_CROP_LIMIT = 320
_MAX_DIFF_HOTSPOTS = 6


def _diff_tile_hotspot(tile, tile_xy, box, path, shape, side):
    ys, xs = np.nonzero(tile)
    center = int(np.argmin((xs - xs.mean()) ** 2 + (ys - ys.mean()) ** 2))
    x = int(xs[center]) + tile_xy[0] + box[0]
    y = int(ys[center]) + tile_xy[1] + box[1]
    height, width = shape[:2]
    crop_w, crop_h = min(_DIFF_CROP_LIMIT, width), min(_DIFF_CROP_LIMIT, height)
    crop_x = min(max(0, x - crop_w // 2), width - crop_w)
    crop_y = min(max(0, y - crop_h // 2), height - crop_h)
    return {"side": side, "point_px": [x, y], "tile_exclusive_px": len(xs),
            "next": {"op": "img_crop", "args": {"path": path, "x": crop_x, "y": crop_y,
                     "w": crop_w, "h": crop_h, "scale": 1.0}}}


def _crop_overlaps(a, b):
    return (max(a["x"], b["x"]) < min(a["x"] + a["w"], b["x"] + b["w"])
            and max(a["y"], b["y"]) < min(a["y"] + a["h"], b["y"] + b["h"]))


def _diff_hotspots(exclusive, box, path, shape, side, limit):
    h, w = exclusive.shape
    size = _DIFF_TILE_SIZE
    rows, cols = np.arange(0, h, size), np.arange(0, w, size)
    counts = np.add.reduceat(np.add.reduceat(exclusive, rows, axis=0), cols, axis=1)
    ranked = (counts.argmax(),) if limit == 1 else np.argsort(-counts.ravel(), kind="stable")
    selected = []
    for index in ranked:
        if not counts.flat[index]:
            break
        row, col = np.unravel_index(index, counts.shape)
        y, x = int(rows[row]), int(cols[col])
        hotspot = _diff_tile_hotspot(exclusive[y:y + size, x:x + size], (x, y), box, path, shape, side)
        crop = hotspot["next"]["args"]
        if any(_crop_overlaps(crop, existing["next"]["args"]) for existing in selected):
            continue
        selected.append(hotspot)
        if len(selected) == limit:
            break
    return selected


def _diff_sheet_destination(path, min_iou, image_paths):
    if min_iou is None:
        raise ValueError("hotspot_sheet requires min_iou")
    if not isinstance(path, str) or os.path.splitext(path)[1].lower() != ".png":
        raise ValueError("hotspot_sheet must be a PNG path")
    destination = os.path.abspath(_win(path))
    normalized_paths = [os.path.normcase(os.path.realpath(_win(p))) for p in image_paths]
    if os.path.normcase(os.path.realpath(destination)) in normalized_paths:
        raise ValueError("hotspot_sheet must differ from both source paths and the diff output")
    return destination


def _native_hotspot_sheet(hotspots, images):
    crops = [hotspot["next"]["args"] for hotspot in hotspots]
    columns = min(3, len(crops))
    rows = (len(crops) + columns - 1) // columns
    tile_w = max(crop["w"] for crop in crops)
    tile_h = max(crop["h"] for crop in crops)
    gap = 8
    width = columns * tile_w + (columns - 1) * gap
    height = rows * tile_h + (rows - 1) * gap
    image = np.zeros((height, width, 4), np.float32)
    panels = []
    for i, (hotspot, crop) in enumerate(zip(hotspots, crops)):
        row, col = divmod(i, columns)
        x, y = col * (tile_w + gap), row * (tile_h + gap)
        sx, sy, w, h = (crop[k] for k in ("x", "y", "w", "h"))
        side = hotspot["side"]
        image[y:y + h, x:x + w] = images[side][sy:sy + h, sx:sx + w]
        px, py = hotspot["point_px"]
        panels.append({"hotspot_index": i, "side": side, "source_path": crop["path"],
                       "source_xywh": [sx, sy, w, h], "sheet_xywh": [x, y, w, h],
                       "point_sheet_px": [x + px - sx, y + py - sy]})
    return image, panels


def _write_hotspot_sheet(path, verdict, hotspots, images):
    if verdict != "fail" or not hotspots:
        reason = {"pass": "gate_passed", "degraded": "gate_degraded", "fail": "no_hotspots"}[verdict]
        return {"ok": False, "status": "skipped", "reason": reason}
    exists = {"ok": False, "status": "error", "reason": "destination_exists", "path": path}
    if os.path.lexists(path):
        return exists
    image, panels = _native_hotspot_sheet(hotspots, images)
    parent = os.path.dirname(path)
    try:
        os.makedirs(parent, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".dsh-hotspot-", dir=parent, ignore_cleanup_errors=True) as staging:
            staged = _save(image, os.path.join(staging, "sheet.png"))
            # Publishing the complete image must not replace a file created by another caller.
            try:
                os.link(staged, path)
            except FileExistsError:
                return exists
    except (OSError, RuntimeError) as error:
        detail = getattr(error, "strerror", None) or type(error).__name__
        return {"ok": False, "status": "error", "reason": "write_failed", "path": path, "error": detail}
    h, w = image.shape[:2]
    return {"ok": True, "status": "written", "path": path, "size": [w, h], "scale": 1.0, "panels": panels}


def img_diff(a, b, out=None, align=True, invert_a=False, invert_b=False, min_iou=None,
             max_hotspots=None, hotspot_sheet=None):
    """两张图的轮廓差分：IoU + 各自独有像素 + 剖面差 + 红蓝叠加图（模型对"哪里多/少"远比"像不像"敏感）。"""
    if min_iou is not None and (type(min_iou) not in (int, float) or not 0 <= min_iou <= 1):
        raise ValueError("min_iou must be a number in [0, 1]")
    if max_hotspots is not None:
        if type(max_hotspots) is not int or not 1 <= max_hotspots <= _MAX_DIFF_HOTSPOTS:
            raise ValueError("max_hotspots must be an integer in [1, 6]")
        if min_iou is None:
            raise ValueError("max_hotspots requires min_iou")
    aa, pa = _load(a)
    ab, pb = _load(b)
    outp = out or (os.path.splitext(pa)[0] + "_vs_" + os.path.splitext(os.path.basename(pb))[0] + "_diff.png")
    sheet_path = _diff_sheet_destination(hotspot_sheet, min_iou, (pa, pb, outp)) if hotspot_sheet is not None else None
    ma = _mask_of(aa, invert=invert_a)
    mb = _mask_of(ab, invert=invert_b)
    unresolved = []
    if min_iou is not None:
        unresolved = [side for side, mask in (("a", ma), ("b", mb))
                      if not np.any(mask) or np.all(mask)]
    box_a = box_b = (0, 0)
    if align:
        ba, bb2 = _bbox(ma), _bbox(mb)
        if ba and bb2:
            box_a, box_b = ba, bb2
            ma = ma[ba[1]:ba[1] + ba[3], ba[0]:ba[0] + ba[2]]
            mb = mb[bb2[1]:bb2[1] + bb2[3], bb2[0]:bb2[0] + bb2[2]]
    H = max(ma.shape[0], mb.shape[0]); W = max(ma.shape[1], mb.shape[1])
    A = np.zeros((H, W), bool); B = np.zeros((H, W), bool)
    A[:ma.shape[0], :ma.shape[1]] = ma
    B[:mb.shape[0], :mb.shape[1]] = mb
    # 度量收敛到共享内核（唯一实现）
    iou, inter, union = _KIT.iou(A, B)
    a_only = int((A & ~B).sum()); b_only = int((B & ~A).sum())
    # 各轴剖面（每列/每行前景比例差）——给出"哪一段胖了/瘦了"
    col_a, col_b = A.mean(axis=0), B.mean(axis=0)
    row_a, row_b = A.mean(axis=1), B.mean(axis=1)
    over = np.zeros((H, W, 4), np.float32)
    over[:, :, 3] = 1.0
    over[:, :, 0] = np.where(A & B, 0.25, 0.0) + np.where(A & ~B, 1.0, 0.0)
    over[:, :, 1] = np.where(A & B, 0.35, 0.0)
    over[:, :, 2] = np.where(A & B, 0.30, 0.0) + np.where(B & ~A, 1.0, 0.0)
    saved = _save(over, outp)
    result = {"ok": True, "a": pa, "b": pb, "aligned_bbox": bool(align), "size": [W, H],
               "iou": (round(float(iou), 4) if iou is not None else None),
               "intersection_px": inter, "union_px": union, "a_only_px": a_only, "b_only_px": b_only,
               "worst_columns": [{"x": int(i), "delta": round(float(col_a[i] - col_b[i]), 4)}
                                 for i in np.argsort(-np.abs(col_a - col_b))[:5]],
               "worst_rows": [{"y": int(i), "delta": round(float(row_a[i] - row_b[i]), 4)}
                              for i in np.argsort(-np.abs(row_a - row_b))[:5]],
               "out": saved,
               "legend": {"white/gray": "重合", "red": "A 独有（多了）", "blue": "B 独有（少了）"},
               "note": "IoU 与像素数都是数字判据；叠加图给「哪里不一样」；对齐是按各自轮廓 bbox 归一"}
    if min_iou is not None:
        measured_iou = None if unresolved else iou
        verdict = "degraded" if measured_iou is None else ("pass" if measured_iou >= min_iou else "fail")
        hotspots = []
        if verdict == "fail":
            for side, count, exclusive, box, path, image in (
                ("a", a_only, A & ~B, box_a, pa, aa),
                ("b", b_only, B & ~A, box_b, pb, ab),
            ):
                if count:
                    hotspots.extend(_diff_hotspots(exclusive, box, path, image.shape, side, max_hotspots or 1))
            if max_hotspots is not None:
                hotspots.sort(key=lambda hotspot: -hotspot["tile_exclusive_px"])
                hotspots = hotspots[:max_hotspots]
        result.update(verdict=verdict, min_iou=min_iou, measured_iou=measured_iou, hotspots=hotspots)
        if unresolved:
            result.update(verdict_reason="unresolved_silhouette", unresolved_silhouettes=unresolved)
        elif measured_iou is None:
            result["verdict_reason"] = "empty_foreground_union"
        if sheet_path is not None:
            result["hotspot_sheet"] = _write_hotspot_sheet(sheet_path, verdict, hotspots, {"a": aa, "b": ab})
    return _j(result)

def img_rectify(path=None, quad=None, out=None, out_w=None, out_h=None, aspect=None,
                known_w_mm=None, invert=False, threshold=None):
    """四角点 → 矩形（**单应校正**）：把照片里的斜视四边形拉成正视矩形，之后再量尺寸才准。

    quad = [[x,y], [x,y], [x,y], [x,y]]，按「左上 → 右上 → 右下 → 左下」顺序给（图像像素坐标）。
    输出尺寸：给 out_w/out_h；或只给 out_w + aspect（宽/高）；给了 known_w_mm 则回 mm_per_px。

    纯 numpy：4 点 DLT 解 8 参数单应（把矩形坐标映射回原图）+ 双线性采样，**不依赖 OpenCV**。
    ⚠ 校正用的四点必须是**同一个平面上的矩形**（例如车侧面的轮距/车长矩形，或地面上的标定框）；
      斜视越强，四点的取点误差被放得越大 —— 建议先用 img_scan 看轮廓再取点。
    """
    import numpy as np
    if not path:
        return _j({"ok": False, "error": "给 path"})
    if not quad or len(quad) != 4:
        return _j({"ok": False, "error": "quad 必须是 4 个点 [[x,y]×4]（左上/右上/右下/左下）"})
    try:
        loaded = _load(path)          # ⚠ _load 返回 (arr, path)，不是裸数组
        arr = loaded[0] if isinstance(loaded, (tuple, list)) else loaded
        if arr is None:
            return _j({"ok": False, "error": "读不到图像: %s" % path})
        src_h, src_w = arr.shape[0], arr.shape[1]
        wo = int(out_w or 0)
        ho = int(out_h or 0)
        if wo <= 0 and ho <= 0:
            return _j({"ok": False, "error": "给 out_w（或 out_w+aspect / out_h）"})
        if wo <= 0:
            wo = int(round(ho * float(aspect or 1.0)))
        if ho <= 0:
            ho = int(round(wo / float(aspect))) if aspect else int(round(wo * 0.5))
        wo, ho = max(8, wo), max(8, ho)
        # 目标矩形角点（左上/右上/右下/左下）→ 原图对应四点，解「矩形→原图」的单应
        rect = [(0.0, 0.0), (float(wo - 1), 0.0), (float(wo - 1), float(ho - 1)), (0.0, float(ho - 1))]
        A, b = [], []
        for (u, v), (x, y) in zip(rect, quad):
            u, v, x, y = float(u), float(v), float(x), float(y)
            A.append([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.append(x)
            A.append([0, 0, 0, u, v, 1, -u * y, -v * y]); b.append(y)
        h = np.linalg.solve(np.array(A, dtype=np.float64), np.array(b, dtype=np.float64))
        yy, xx = np.mgrid[0:ho, 0:wo].astype(np.float64)
        den = h[6] * xx + h[7] * yy + 1.0
        den = np.where(np.abs(den) < 1e-12, 1e-12, den)
        sx = (h[0] * xx + h[1] * yy + h[2]) / den
        sy = (h[3] * xx + h[4] * yy + h[5]) / den
        x0 = np.floor(sx).astype(np.int64); y0 = np.floor(sy).astype(np.int64)
        fx = (sx - x0)[..., None]; fy = (sy - y0)[..., None]
        x0c = np.clip(x0, 0, src_w - 2); y0c = np.clip(y0, 0, src_h - 2)
        x1c = x0c + 1; y1c = y0c + 1
        a00 = arr[y0c, x0c]; a01 = arr[y0c, x1c]; a10 = arr[y1c, x0c]; a11 = arr[y1c, x1c]
        outarr = (a00 * (1 - fx) * (1 - fy) + a01 * fx * (1 - fy) +
                  a10 * (1 - fx) * fy + a11 * fx * fy).astype(np.float32)
        op = out or (str(path).rsplit(".", 1)[0] + "_rect.png")
        p = _save(outarr, op)
        res = {"ok": True, "out": p, "out_size": [wo, ho], "src_size": [src_w, src_h],
               "homography_rect_to_src": [round(float(t), 6) for t in h],
               "note": "校正后的图直接喂 vehicle_sections / img_scan 才准；斜视越小越准"}
        if known_w_mm:
            res["mm_per_px"] = round(float(known_w_mm) / float(wo), 6)
        return _j(res)
    except Exception as e:
        return _j({"ok": False, "error": "%s: %s" % (type(e).__name__, str(e)[:220])})
