# -*- coding: utf-8 -*-
"""Viewport offscreen capture, render.opengl fallback, and capture() orchestration."""
import json
import os
import time

import bpy

from .common import EMPTY_PNG_BYTES, _find_view3d, _hook, _j, _spec, write_png
from .diag import _coverage, _empty_frame_note, _fit_camera, _frame_metrics, _near_clip_note, _objects_in_frame, _scene_bbox
from .matrices import _camera_matrices, _current_matrices, _frame_from_matrices, make_proj_matrix, make_view_matrix
from .readback import _offscreen_read, fallback_for, readback_probe


class _HardCaptureError(RuntimeError):
    """语义错误（PANO / 没有相机 / 名字对不上）：不许静默换成别的机位，直接回 ok:false。"""


_FRAMING_HINT = ("current / camera 的机位只能来自真实视口或相机矩阵：请改用 viewpoint=viewport / render，"
                 "或显式给 from + look_at")


def _framing_unavailable(reason):
    """current / camera 拿不到可信机位 → fail-closed（不许用 spec 默认机位冒充）。"""
    return "framing_unavailable: %s" % reason


def _resolve_camera(s):
    """mode=camera 的相机解析（错误信息与 3.x 保持一致，宿主按 unsupported 分派提示）。"""
    raw = s.get("camera")
    wanted = str(raw).strip() if raw is not None else ""
    if wanted and wanted.lower() != "true":
        cam = bpy.data.objects.get(wanted)
        if cam is None or getattr(cam, "type", "") != "CAMERA":
            raise _HardCaptureError("unsupported: 没有名为 %s 的相机对象" % wanted)
        return cam
    cam = bpy.context.scene.camera
    if cam is None:
        raise _HardCaptureError("unsupported: 场景没有活动相机（scene.camera 为空）")
    return cam


def _capture_viewport(s, vm=None, pm=None, width=None, height=None):
    """GPUOffScreen 离屏绘制；vm/pm 省略时按 s 的相机参数自建（current/camera 模式传入现成矩阵）。"""
    import gpu
    win, area, reg, space = _hook("_find_view3d", _find_view3d)(s.get("area"))
    try:
        gpu.init()  # 后台/未初始化时必需；GUI 下已初始化，抛错忽略
    except Exception:
        pass
    w = int(width or s["width"]); h = int(height or s["height"])
    if vm is None:
        vm = _hook("make_view_matrix", make_view_matrix)(s["from"], s["look_at"])
    if pm is None:
        pm = _hook("make_proj_matrix", make_proj_matrix)(
            s["width"], s["height"], s["lens"], s["sensor"], s["clip_start"], s["clip_end"],
            s["sensor_fit"], s["ortho"], s["ortho_scale"], s["shift_x"], s["shift_y"])
    old_shading = None
    old_overlays = None
    try:
        if s["shading"]:
            old_shading = space.shading.type
            space.shading.type = str(s["shading"]).upper()
        if s["overlays"] is not None:
            old_overlays = space.overlay.show_overlays
            space.overlay.show_overlays = bool(s["overlays"])
        c = s["clear"]
        clear = (float(c[0]), float(c[1]), float(c[2]), float(c[3]) if len(c) > 3 else 1.0)
        scene = getattr(win, "scene", None) or bpy.context.scene
        vl = getattr(win, "view_layer", None) or bpy.context.view_layer

        def _draw(off):
            off.draw_view3d(scene, vl, space, reg, vm, pm,
                            do_color_management=bool(s["color_management"]),
                            draw_background=bool(s["background"]))

        rgba = _hook("_offscreen_read", _offscreen_read)(w, h, clear, _draw)
    finally:
        if old_shading is not None:
            try:
                space.shading.type = old_shading
            except Exception:
                pass
        if old_overlays is not None:
            try:
                space.overlay.show_overlays = old_overlays
            except Exception:
                pass
    return rgba, {"region": [reg.x, reg.y, reg.width, reg.height], "area": [area.x, area.y, area.width, area.height],
                  "shading_used": space.shading.type}


def _framing(s, mode):
    """→ (vm, pm, w, h, extra)。viewport 的机位本来就来自 spec，返回全 None。"""
    if mode == "camera":
        vm, pm, w, h, cam_extra = _hook("_camera_matrices", _camera_matrices)(
            s, bpy.context.scene, _resolve_camera(s))
        s["width"], s["height"] = w, h
        return vm, pm, w, h, (cam_extra or {})
    if mode == "current":
        _win, _area, reg, space = _hook("_find_view3d", _find_view3d)(s.get("area"))
        vm, pm = _hook("_current_matrices", _current_matrices)(
            space, reg, s["width"], s["height"], float(s.get("clip_start") or 0.1))
        return vm, pm, None, None, {}
    return None, None, None, None, {}


def _degrade(s, mode, probe, msg, vm, pm, w, h, meta):
    """降级决策 + 机位保障 → (err, hard)；都为 None 表示"不降级，继续走离屏"。

    current / camera 反解不出可信机位时返回 hard —— 它们没有"spec 机位"这条合理退路，
    拿默认的 (7,-7,5)→(0,0,1) 出图正是 issue #14 要消灭的"机位与视野不一致还回 ok"。
    """
    fb = _hook("fallback_for", fallback_for)(mode, probe, msg)
    if not fb["fallback"]:
        return None, (msg or None)
    meta["framing_inverse"] = _frame_from_matrices(s, vm, pm, w, h)
    if mode in ("current", "camera") and meta["framing_inverse"] != "ok":
        return None, _framing_unavailable(meta["framing_inverse"])
    return fb["reason"], None


def _offscreen_frame(s, mode, probe):
    """viewport / current / camera 的统一离屏尝试 → (rgba, meta, err, hard, extra, (vm, pm))。

    err 非空 = 该走 render.opengl 兜底（探针不可信 / 绘制抛异常）；
    hard 非空 = 直接 ok:false：语义错误（PANO / 没有相机），或 current/camera 拿不到可信机位。
    viewport 没有 3D 视口时按 spec 的 from/look_at 兜底是合理的（它本来就是 spec 驱动），
    current/camera 不行 —— 那会把默认机位当成用户机位。
    """
    vm = pm = w = h = None
    meta = {}
    extra = {}
    try:
        vm, pm, w, h, framing_extra = _framing(s, mode)
    except Exception as e:
        msg = "%s: %s" % (type(e).__name__, e)
        if isinstance(e, _HardCaptureError) or "unsupported:" in msg:
            return None, meta, None, msg, extra, (None, None)
        if mode in ("current", "camera"):
            meta["framing_inverse"] = "skipped: %s" % msg
            return None, meta, None, _framing_unavailable(meta["framing_inverse"]), extra, (None, None)
        err, hard = _degrade(s, mode, probe, msg, None, None, None, None, meta)
        return None, meta, err, hard, extra, (None, None)
    extra.update(framing_extra)
    err, hard = _degrade(s, mode, probe, None, vm, pm, w, h, meta)
    if err or hard:
        return None, meta, err, hard, extra, (vm, pm)
    cap_vp = _hook("_capture_viewport", _capture_viewport)
    try:
        if mode == "camera":
            rgba, cap_meta = cap_vp(s, vm, pm, w, h)
        elif mode == "current":
            rgba, cap_meta = cap_vp(s, vm, pm)
        else:
            rgba, cap_meta = cap_vp(s)
    except Exception as e:
        msg = "%s: %s" % (type(e).__name__, e)
        if "unsupported:" in msg:
            return None, meta, None, msg, extra, (vm, pm)
        err, hard = _degrade(s, mode, probe, msg, vm, pm, w, h, meta)
        return None, meta, err, hard, extra, (vm, pm)
    return rgba, (cap_meta or {}), None, None, extra, (vm, pm)


def _capture_render(s):
    """临时相机 + viewport OpenGL 渲染（Workbench/EEVEE 快渲），结束后逐项还原。"""
    from mathutils import Vector
    scene = bpy.context.scene
    vl = bpy.context.view_layer
    cam_data = bpy.data.cameras.new("dsh_view_tmp_cam")
    cam = bpy.data.objects.new("dsh_view_tmp_cam", cam_data)
    saved = {}
    try:
        cam_data.lens = s["lens"]
        cam_data.sensor_width = s["sensor"]
        cam_data.sensor_fit = "AUTO" if s["sensor_fit"].upper().startswith("AUTO") else s["sensor_fit"].upper()
        cam_data.type = "ORTHO" if s["ortho"] else "PERSP"
        if s["ortho"]:
            cam_data.ortho_scale = s["ortho_scale"]
        cam_data.clip_start = s["clip_start"]
        cam_data.clip_end = s["clip_end"]
        cam_data.shift_x = s["shift_x"]
        cam_data.shift_y = s["shift_y"]
        cam.location = Vector(s["from"])
        cam.rotation_euler = (Vector(s["look_at"]) - Vector(s["from"])).to_track_quat("-Z", "Y").to_euler()
        scene.collection.objects.link(cam)
        vl.update()
        r = scene.render
        saved = {"camera": scene.camera, "engine": r.engine, "rx": r.resolution_x, "ry": r.resolution_y,
                 "pct": r.resolution_percentage, "fp": r.filepath, "fmt": r.image_settings.file_format,
                 "color_mode": r.image_settings.color_mode}
        scene.camera = cam
        r.engine = s["engine"]
        r.resolution_x = s["width"]; r.resolution_y = s["height"]; r.resolution_percentage = 100
        r.filepath = s["path"]; r.image_settings.file_format = "PNG"; r.image_settings.color_mode = "RGBA"
        if s["shading"]:
            try:
                scene.display.shading.type = str(s["shading"]).upper()
            except Exception:
                pass
        bpy.ops.render.opengl(write_still=True, view_context=False)
    finally:
        try:
            if saved.get("camera") is None and scene.camera is not None:
                scene.camera = None
            elif saved.get("camera") is not None:
                scene.camera = saved["camera"]
            if saved:
                scene.render.engine = saved["engine"]
                scene.render.resolution_x = saved["rx"]; scene.render.resolution_y = saved["ry"]
                scene.render.resolution_percentage = saved["pct"]
                scene.render.filepath = saved["fp"]
                scene.render.image_settings.file_format = saved["fmt"]
                scene.render.image_settings.color_mode = saved["color_mode"]
        except Exception:
            pass
        try:
            bpy.data.objects.remove(cam, do_unlink=True)
            bpy.data.cameras.remove(cam_data)
        except Exception:
            pass
    return None, {"method": "render.opengl", "engine": s["engine"], "output": s["path"]}


def capture(spec_json, probe=None):
    """出图主入口：按 spec 出一帧 PNG，返回 JSON（含路径/尺寸/矩阵/耗时/verdict）。

    probe 可选注入（单测 / 上层复用自己的探针结论）；缺省时离屏模式自己跑一次探针。
    mode=render 是兜底终点，不跑探针。
    """
    t0 = time.perf_counter()
    s = _spec(json.loads(spec_json) if isinstance(spec_json, str) else spec_json)
    path = s["path"]
    d = os.path.dirname(path)
    if d and not os.path.isdir(d):
        os.makedirs(d, exist_ok=True)
    meta = {}
    rgba = None
    mode = s["mode"].lower()
    err = None
    vm = pm = None
    extra = {}
    if s.get("fit"):
        try:
            extra["fit"] = _hook("_fit_camera", _fit_camera)(s)
        except Exception as e:
            return _j({"ok": False, "verdict": "fail", "mode": mode,
                       "error": "%s: %s" % (type(e).__name__, e),
                       "hint": "fit=object|scene 或 fit=<对象名>；也可以显式给 from/look_at"})
    if mode in ("viewport", "current", "camera"):
        if probe is None:
            probe = _hook("readback_probe", readback_probe)()
        rgba, meta, err, hard, extra2, (vm, pm) = _offscreen_frame(s, mode, probe)
        extra.update(extra2)
        meta["readback_probe"] = probe   # 回执必须能自证"这次为什么用这条路"（#14 无静默）
        if hard:
            bad = {"ok": False, "verdict": "fail", "verdict_reason": hard, "mode": mode, "error": hard}
            if hard.startswith("framing_unavailable:"):
                bad["hint"] = _FRAMING_HINT
            bad["meta"] = meta
            return _j(bad)
        if err:
            mode = "render"          # 自动降级：探针不可信 / 没有 3D 视口 / 绘制抛异常
    meta["fallback_from"] = err      # 唯一一份（issue #14 要求放 meta）
    make_vm = _hook("make_view_matrix", make_view_matrix)
    make_pm = _hook("make_proj_matrix", make_proj_matrix)
    bbox_fn = _hook("_scene_bbox", _scene_bbox)
    if rgba is None:
        rgba, meta2 = _hook("_capture_render", _capture_render)(s)
        meta.update(meta2 or {})
        if not os.path.isfile(path):
            reason = err or "出图失败（viewport 与 render 两条路都没产出）"
            return _j({"ok": False, "verdict": "fail", "verdict_reason": reason,
                       "error": reason, "mode": mode, "meta": meta})
        size = os.path.getsize(path)
        bbox_r = bbox_fn()
        metrics_r = _frame_metrics(s, bbox_r)
        need_diag_r = bool(s.get("diagnostics")) or int(size) < EMPTY_PNG_BYTES
        warn_r = _near_clip_note(s, bbox_r, 0.0) if need_diag_r else None
        out_r = {"ok": True, "verdict": "degraded" if err else "pass", "verdict_reason": err,
                 "mode": mode, "path": path, "bytes": size,
                 "width": s["width"], "height": s["height"],
                 "diagnostics": need_diag_r,
                 "coverage_estimate": None, "scene_bbox": bbox_r,
                 "warning": (warn_r or (None if bbox_r else (_empty_frame_note(0.0, None, s) if need_diag_r else None))),
                 "px_per_mm": metrics_r["px_per_mm"],
                 "visible_threshold_mm": metrics_r["visible_threshold_mm"],
                 "clip_start": s["clip_start"], "frame_metrics": metrics_r,
                 "matrix": {"view": [[round(v, 6) for v in r] for r in make_vm(s["from"], s["look_at"])],
                            "proj": [[round(v, 6) for v in r] for r in make_pm(
                                s["width"], s["height"], s["lens"], s["sensor"], s["clip_start"], s["clip_end"],
                                s["sensor_fit"], s["ortho"], s["ortho_scale"], s["shift_x"], s["shift_y"])]},
                 "meta": meta, "ms": int((time.perf_counter() - t0) * 1000), "spec": s}
        out_r.update(extra)
        return _j(out_r)
    n = _hook("write_png", write_png)(path, s["width"], s["height"], rgba)
    cov = _coverage(rgba, s["width"], s["height"], None)
    bbox = bbox_fn()
    metrics = _frame_metrics(s, bbox)
    need_diag = bool(s.get("diagnostics")) or int(n) < EMPTY_PNG_BYTES or cov <= 0.004
    in_frame = margin_px = None
    if need_diag:
        try:
            in_frame, margin_px = _objects_in_frame(s, vm, pm)
        except Exception:
            in_frame, margin_px = None, None
    warn = _near_clip_note(s, bbox, cov) if need_diag else None
    if warn is None and need_diag:
        warn = _empty_frame_note(cov, bbox, s, in_frame)
    out = {"ok": True, "verdict": "pass", "verdict_reason": None,
           "mode": mode, "path": path, "bytes": n,
           "diagnostics": need_diag,
           "width": s["width"], "height": s["height"],
           "coverage_estimate": round(float(cov), 6), "scene_bbox": bbox,
           "objects_in_frame": in_frame, "min_margin_px": margin_px, "warning": warn,
           "px_per_mm": metrics["px_per_mm"],
           "visible_threshold_mm": metrics["visible_threshold_mm"],
           "frame_metrics": metrics, "clip_start": s["clip_start"],
           "matrix": {"view": [[round(v, 6) for v in r] for r in
                               (vm if vm is not None else make_vm(s["from"], s["look_at"]))],
                      "proj": [[round(v, 6) for v in r] for r in
                               (pm if pm is not None else make_pm(
                                   s["width"], s["height"], s["lens"], s["sensor"], s["clip_start"], s["clip_end"],
                                   s["sensor_fit"], s["ortho"], s["ortho_scale"], s["shift_x"], s["shift_y"]))]},
           "meta": meta, "ms": int((time.perf_counter() - t0) * 1000), "spec": s}
    out.update(extra)
    return _j(out)
