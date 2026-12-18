# -*- coding: utf-8 -*-
"""Framing, coverage, scene bbox, auto-fit camera, and near-clip diagnostics."""
import bpy

from .common import _hook
from .matrices import make_proj_matrix, make_view_matrix


def _scene_bbox():
    """当前场景可见 mesh 的世界 bbox + 最长边（给"瞄空"自诊断建议用）。"""
    from mathutils import Vector
    import numpy as np
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH" and not (o.hide_render or o.hide_viewport)]
    if not meshes:
        return None
    pts = []
    for o in meshes:
        for c in o.bound_box:
            p = o.matrix_world @ Vector(c)
            pts.append((p.x, p.y, p.z))
    A = np.asarray(pts, dtype=float)
    mn, mx = A.min(axis=0), A.max(axis=0)
    size = mx - mn
    return {"min": [round(float(x), 4) for x in mn], "max": [round(float(x), 4) for x in mx],
            "center": [round(float(x), 4) for x in (mn + mx) / 2.0],
            "span": round(float(size.max()), 4), "objects": len(meshes)}


def _coverage(rgba, w, h, clear=None, stride=4):
    """画面里"非底色像素"占比（0..1）——判"自定义视角是不是瞄空了"。子采样（约 1/16 像素）。"""
    try:
        import numpy as np
        A = np.frombuffer(rgba, dtype="uint8").reshape(h, w, 4)[::stride, ::stride, :3].astype("int16")
        if clear and len(clear) >= 3:
            ref = np.asarray([int(round(float(c) * 255.0)) for c in clear[:3]], dtype="int16")
            return float((np.abs(A - ref).max(axis=2) > 8).mean())
        flat = A.reshape(-1, 3)
        if len(flat) == 0:
            return 0.0
        uniq, cnt = np.unique(flat, axis=0, return_counts=True)
        ref = uniq[int(np.argmax(cnt))]
        return float((np.abs(flat - ref).max(axis=1) > 8).mean())
    except Exception:
        try:
            n = len(rgba) // 4
            if n == 0:
                return 0.0
            base = tuple(int(round(float(c) * 255.0)) for c in (clear or [0, 0, 0])[:3])
            step = int(max(1, stride))
            diff = total = 0
            for i in range(0, n, step):
                j = i * 4
                total += 1
                if ((rgba[j] - base[0]) ** 2 + (rgba[j + 1] - base[1]) ** 2 + (rgba[j + 2] - base[2]) ** 2) > 64:
                    diff += 1
            return diff / max(1, total)
        except Exception:
            return 0.0


_LATERAL_CLIP_LIMIT = 1.2  # ten-percent allowance on each side


def _outside_frustum(corners):
    return any(
        all(sign * corner[axis] > limit * corner.w for corner in corners)
        for axis, limit in enumerate((_LATERAL_CLIP_LIMIT, _LATERAL_CLIP_LIMIT, 1.0))
        for sign in (-1, 1)
    )


def _projected_box_margin(corners, width, height):
    margin = None
    may_cross_frame = False
    for corner in corners:
        w_clip = corner.w
        if w_clip <= 1e-9:
            may_cross_frame = True
            continue
        x, y = abs(corner.x), abs(corner.y)
        may_cross_frame |= max(x, y) > w_clip
        if abs(corner.z) > w_clip or max(x, y) > _LATERAL_CLIP_LIMIT * w_clip:
            continue
        px = min((1.0 - x / w_clip) * width, (1.0 - y / w_clip) * height) * 0.5
        margin = px if margin is None else min(margin, px)
    if margin is None:
        return 0.0
    return min(0.0, margin) if may_cross_frame else margin


def _objects_in_frame(s, vm=None, pm=None):
    """以齐次裁剪面保守筛选包围盒；入框候选不等于可见像素。"""
    from mathutils import Vector
    if vm is None:
        vm = _hook("make_view_matrix", make_view_matrix)(s["from"], s["look_at"])
    if pm is None:
        pm = _hook("make_proj_matrix", make_proj_matrix)(
            s["width"], s["height"], s["lens"], s["sensor"], s["clip_start"], s["clip_end"],
            s["sensor_fit"], s["ortho"], s["ortho_scale"], s["shift_x"], s["shift_y"])
    vpm = pm @ vm
    width, height = float(s["width"]), float(s["height"])
    names, best = [], None
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH" or obj.hide_render or obj.hide_viewport:
            continue
        world = obj.matrix_world
        corners = [vpm @ (world @ Vector((*corner, 1.0))) for corner in obj.bound_box]
        if _outside_frustum(corners):
            continue
        names.append(obj.name)
        margin = _projected_box_margin(corners, width, height)
        best = margin if best is None else min(best, margin)
    return names, (None if best is None else round(float(best), 4))


def _empty_frame_note(cov, bbox, s, in_frame=None):
    """画面几乎为空时的可执行告警（而不是让用户自己去按 Home）。"""
    if cov is None:
        if in_frame is None or len(in_frame) != 0:
            return None
    elif cov > 0.004:
        return None
    sug = None
    if bbox:
        import math as _m
        c = bbox["center"]
        span = max(float(bbox["span"]), 1e-6)
        v = [float(s["from"][i]) - c[i] for i in range(3)]
        n = _m.sqrt(sum(x * x for x in v)) or 1.0
        d = 2.2 * span
        sug = {"look_at": c, "from": [round(c[i] + v[i] / n * d, 4) for i in range(3)], "lens": s["lens"]}
    return {"code": "frame_looks_empty", "coverage": round(float(cov or 0.0), 6), "scene_bbox": bbox, "suggest": sug,
            "objects_in_frame": list(in_frame or []),
            "why": ("没有估计可能入框的网格包围盒" if cov is None
                    else "画面里几乎只剩底色 —— 自定义视角多半瞄空"),
            "hint": ("用返回的 scene_bbox.center 当 look_at；或直接用 suggest 里那组 from/look_at 再出一次"
                     if sug else "当前场景没有可见 mesh —— 自定义视角当然只有底色")}


# ---------------------------------------------------------------- v4：自动取景 + 标定（反馈 6）

def _fit_objects(s):
    """fit=object|scene|<name> → 参与取景的对象（默认：选中，其次全部可见 mesh）。"""
    fit = s.get("fit")
    scene_meshes = [o for o in bpy.context.scene.objects
                    if o.type == "MESH" and not (o.hide_render or o.hide_viewport)]
    if isinstance(fit, str):
        key = fit.strip().lower()
        if key in ("", "false", "none", "off", "0"):
            return []
        if key not in ("true", "auto", "object", "selected", "scene"):
            ob = bpy.data.objects.get(fit)
            if ob is None:
                raise ValueError("fit_object=%s 不存在（bpy.data.objects 里没有这个名字）" % fit)
            return [ob]
        if key == "scene":
            return scene_meshes
        sel = [o for o in bpy.context.selected_objects if o.type == "MESH"]
        return sel or scene_meshes
    if fit is True:
        sel = [o for o in bpy.context.selected_objects if o.type == "MESH"]
        return sel or scene_meshes
    return []


def _world_corners(objs):
    from mathutils import Vector
    pts = []
    for ob in objs:
        try:
            for c in ob.bound_box:
                pts.append(ob.matrix_world @ Vector((c[0], c[1], c[2])))
        except Exception:
            continue
    return pts


def _perspective_fit_distance(s, pts, center, forward, margin):
    # Use the same camera basis and horizontal/vertical scale as viewport capture.
    world_to_camera = forward.to_track_quat("-Z", "Y").inverted()
    proj = _hook("make_proj_matrix", make_proj_matrix)(
        s["width"], s["height"], s["lens"], s["sensor"], s["clip_start"], s["clip_end"],
        s["sensor_fit"])
    scale_x, scale_y = float(proj[0][0]), float(proj[1][1])
    near = float(s["clip_start"]) + 1e-5  # from/look_at are rounded to six decimals
    dist = 0.001
    for point in pts:
        x, y, z = world_to_camera @ (point - center)
        # At distance d this corner is d - z deep. It must clear both
        # padded side planes and the near plane, not just fit at the center.
        dist = max(dist, z + max(near, margin * max(abs(x) * scale_x, abs(y) * scale_y)))
    return dist


def _fit_camera(s):
    """按对象世界 bbox 一次框全：改 from/look_at/(ortho, ortho_scale)。

    默认正交（覆盖率与距离无关，近摄不会因为 near clip 全白）；显式给
    ortho=false 时才按视锥算距离。
    """
    from mathutils import Vector
    objs = _fit_objects(s)
    pts = _world_corners(objs)
    if not pts:
        raise ValueError("fit_object 没有可框的 mesh（选中为空且场景没有可见 mesh）")
    mn = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    mx = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    center = (mn + mx) * 0.5
    span = mx - mn
    frm = s.get("from") or [center.x + 1.0, center.y - 1.0, center.z + 0.8]
    forward = Vector((center.x - float(frm[0]), center.y - float(frm[1]), center.z - float(frm[2])))
    if forward.length < 1e-9:
        forward = Vector((1.0, -1.0, -0.8))
    forward.normalize()
    w, h = float(s["width"]), float(s["height"])
    margin = float(s.get("fit_margin") or 1.15)
    use_ortho = bool(s.get("ortho")) or not s.get("ortho_given")
    if use_ortho:
        up = Vector((0.0, 0.0, 1.0))
        right = forward.cross(up)
        if right.length < 1e-6:
            right = Vector((1.0, 0.0, 0.0))
        right.normalize()
        true_up = right.cross(forward).normalized()
        xs = [(p - center).dot(right) for p in pts]
        ys = [(p - center).dot(true_up) for p in pts]
        zs = [(p - center).dot(forward) for p in pts]
        wbox = max(xs) - min(xs)
        hbox = max(ys) - min(ys)
        depth = max(zs) - min(zs)
        if w >= h:
            sx = max(wbox, hbox * (w / h)) * margin
        else:
            sx = max(hbox, wbox * (h / w)) * margin
        s["ortho"] = True
        s["ortho_scale"] = float(max(0.001, sx))
        dist = max(0.001, depth * 1.5 + max(wbox, hbox) * 2.0)
    else:
        dist = _perspective_fit_distance(s, pts, center, forward, margin)
    s["from"] = [round(center.x - forward.x * dist, 6),
                 round(center.y - forward.y * dist, 6),
                 round(center.z - forward.z * dist, 6)]
    s["look_at"] = [round(center.x, 6), round(center.y, 6), round(center.z, 6)]
    return {
        "objects": [getattr(o, "name", "") for o in objs][:40],
        "bbox": {"center": [round(float(v), 6) for v in center],
                 "span": [round(float(v), 6) for v in span]},
        "ortho": bool(s.get("ortho")),
        "ortho_scale": round(float(s.get("ortho_scale") or 0.0), 6) or None,
        "distance": round(float(dist), 6),
        "frame_margin": margin,
        "direction": [round(float(forward.x), 4), round(float(forward.y), 4), round(float(forward.z), 4)],
    }


def _frame_metrics(s, bbox=None):
    """像素↔毫米标定：PX_PER_MM + 可见阈值（4.5 px 经验值，见反馈 6 探针表）。"""
    w = float(s.get("width") or 0)
    h = float(s.get("height") or 0)
    ppm = None
    frame_w_mm = None
    focus = None
    if w > 0:
        if s.get("ortho"):
            sx = float(s.get("ortho_scale") or 0.0)
            x_extent = sx if w >= h else sx * (w / max(h, 1.0))
            if x_extent > 0:
                frame_w_mm = x_extent * 1000.0
                ppm = w / frame_w_mm
        else:
            # 透视标定按**目标中心**量 focus：custom / ROI 的 look_at 就是 ROI/目标中心，
            # 近摄时若拿场景 bbox 中心（可能是整机中心）会严重低估 px_per_mm。
            # current / camera 没有显式目标中心（camera 的 look_at 是单位前向点），退回场景 bbox 中心。
            mode = str(s.get("mode") or "").strip().lower()
            if mode in ("current", "camera"):
                center = bbox["center"] if bbox else None
            else:
                center = s.get("look_at") or (bbox["center"] if bbox else None)
            if center is not None:
                focus = ((float(s["from"][0]) - float(center[0])) ** 2 +
                         (float(s["from"][1]) - float(center[1])) ** 2 +
                         (float(s["from"][2]) - float(center[2])) ** 2) ** 0.5
            if focus and focus > 0 and float(s.get("lens") or 0) > 0:
                frame_w_m = 2.0 * focus * (float(s["sensor"]) * 0.5 / float(s["lens"]))
                frame_w_mm = frame_w_m * 1000.0
                ppm = w / frame_w_mm
    return {
        "px_per_mm": round(float(ppm), 4) if ppm else None,
        "frame_width_mm": round(float(frame_w_mm), 2) if frame_w_mm else None,
        "visible_threshold_mm": round(4.5 / float(ppm), 3) if ppm else None,
        "focus_distance": round(float(focus), 6) if focus else None,
        "clip_start": round(float(s.get("clip_start") or 0.0), 6),
        "ortho": bool(s.get("ortho")),
        "ortho_scale": round(float(s.get("ortho_scale") or 0.0), 6) or None,
    }


def _near_clip_note(s, bbox, cov):
    """近摄全白：距离 < clip_start 时先说清 near clip，而不是报"瞄空"。"""
    if cov is None or cov > 0.004:
        return None
    clip = float(s.get("clip_start") or 0.1)
    center = bbox["center"] if bbox else s.get("look_at") or [0, 0, 0]
    d = ((float(s["from"][0]) - float(center[0])) ** 2 +
         (float(s["from"][1]) - float(center[1])) ** 2 +
         (float(s["from"][2]) - float(center[2])) ** 2) ** 0.5
    if d >= clip:
        return None
    return {
        "code": "frame_clipped_by_near_plane",
        "coverage": round(float(cov), 6),
        "clip_start": round(clip, 6),
        "camera_distance": round(float(d), 6),
        "suggest_clip_start": round(max(0.0005, d * 0.5), 6),
        "why": "相机到目标的距离 %.4g BU < clip_start %.4g BU：整帧被近裁剪面切掉（不是瞄空）" % (d, clip),
        "hint": "把 clip_start 设成 %.4g（或把相机拉远到 > %.4g BU）再取一次；毫米级零件默认 0.1 BU 必然全白" % (max(0.0005, d * 0.5), clip),
    }
