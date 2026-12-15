# -*- coding: utf-8 -*-
"""worker `_see` 的渲染/着色/预设辅助（从 worker.py 拆出，守住文件预算）。

保持 worker.py 里的 `_see` 编排与测试兼容的名字：这些 helper 由 worker.py re-export；
预设快照/还原/回读校验复用 runtime/py/_shared/see_preset.py，与 GUI 通道同口径。
"""
import base64
import importlib
import os
import re
import sys
import time


def _warn(where, exc):
    text = ("%s: %s" % (type(exc).__name__, exc) if isinstance(exc, BaseException) else str(exc))[:240]
    try:
        sys.stderr.write("DSH_WORKER_WARN %s %s\n" % (where, text))
        sys.stderr.flush()
    except (OSError, ValueError):
        pass
    return text


_DISPLAY_SHADING_KEYS = (
    "type", "light", "color_type", "single_color", "show_cavity", "cavity_type",
    "show_shadows", "show_object_outline", "object_outline_color", "show_specular_highlight",
)
_COLOR_KEYS = ("single_color", "object_outline_color")


def _preset_mod():
    root = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
    if root not in sys.path:
        sys.path.insert(0, root)
    try:
        return importlib.import_module("runtime.py._shared.see_preset")
    except ImportError:
        return importlib.import_module("_shared.see_preset")


def _shading_color_type(spec):
    """shading 枚举的第二道防线：大小写不敏感，小写 material 不能退化成 SINGLE 灰模。"""
    return "MATERIAL" if str(spec.get("shading")).strip().upper() == "MATERIAL" else "SINGLE"


def _see_scene_camera(bpy, sc, spec):
    """camera 视角要用的相机对象；缺相机/名字错/不是相机都抛 LookupError。"""
    name = str(spec.get("camera") or "").strip()
    cam = bpy.data.objects.get(name) if name else getattr(sc, "camera", None)
    if cam is None:
        raise LookupError("没有可用相机（viewpoint=camera 需要 %s）" % (name or "sc.camera"))
    if name and str(getattr(cam, "type", "") or "") != "CAMERA":
        raise LookupError("%r 不是相机（viewpoint=camera 只接受相机对象）" % name)
    return cam


def _see_saved(sc):
    """渲染前快照：成功和失败都要还原（worker 是常驻进程，场景状态不能漏）。"""
    disp = getattr(sc, "display", None)
    sh = getattr(disp, "shading", None)
    display = {}
    for key in _DISPLAY_SHADING_KEYS:
        if sh is not None and hasattr(sh, key):
            value = getattr(sh, key)
            display[key] = tuple(value) if key in _COLOR_KEYS and value else value
    if disp is not None and hasattr(disp, "render_aa"):
        display["render_aa"] = getattr(disp, "render_aa", None)
    return {"engine": sc.render.engine, "rx": sc.render.resolution_x, "ry": sc.render.resolution_y,
            "pct": sc.render.resolution_percentage, "fp": sc.render.filepath, "camera": sc.camera,
            "fmt": sc.render.image_settings.file_format, "cm": sc.render.image_settings.color_mode,
            "transparent": bool(getattr(sc.render, "film_transparent", False)),
            "display": display}


def _see_restore_display(sc, saved):
    """display.shading / render_aa 也是渲染设置：不还原会让下一次 see 继承上一次的着色。"""
    keep = (saved or {}).get("display") or {}
    disp = getattr(sc, "display", None)
    sh = getattr(disp, "shading", None)
    for attr, value in keep.items():
        target = disp if attr == "render_aa" else sh
        if value is None or target is None:
            continue
        try:
            setattr(target, attr, tuple(value) if attr in _COLOR_KEYS else value)
        except (AttributeError, TypeError, ValueError, RuntimeError) as e:
            _warn("see.restore." + attr, e)


def _parse_vec3(val, field="vec3"):
    """Parse [x, y, z] or 'x,y,z' / 'x y z' into a 3-float tuple."""
    if isinstance(val, str):
        parts = [p for p in re.split(r"[\s,]+", val.strip()) if p]
    elif isinstance(val, (list, tuple)):
        parts = list(val)
    else:
        raise ValueError("%s 必须是 3 元数组或坐标字符串" % field)
    if len(parts) < 3:
        raise ValueError("%s 需要至少 3 个数值" % field)
    return (float(parts[0]), float(parts[1]), float(parts[2]))


def _see_camera(bpy, sc, spec, Vector):
    """建临时相机并设机位/镜头/正交；删除由调用方的 finally 负责。"""
    loc = _parse_vec3(spec["from"], "from")
    look = _parse_vec3(spec["look_at"], "look_at")
    cd = bpy.data.cameras.new("__dsh_see_cam")
    cam = bpy.data.objects.new("__dsh_see_cam", cd)
    sc.collection.objects.link(cam)
    cam.location = loc
    if Vector is not None:
        cam.rotation_euler = (Vector(look) - Vector(cam.location)).to_track_quat("-Z", "Y").to_euler()
    cam.data.lens = float(spec.get("lens") or 50.0)
    if bool(spec.get("ortho")):
        cam.data.type = "ORTHO"
        cam.data.ortho_scale = float(spec.get("ortho_scale") or 10.0)
    sc.camera = cam
    return cam


def _see_render_setup(sc, spec, width, height, path):
    """Workbench 离屏渲染参数（分辨率/格式/着色），与 geo.quick_views 同源。"""
    sc.render.engine = "BLENDER_WORKBENCH"
    sc.render.resolution_x = width
    sc.render.resolution_y = height
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGBA"
    sc.render.filepath = path
    try:
        sc.render.film_transparent = True
    except (AttributeError, TypeError, ValueError) as e:
        _warn("see.film_transparent", e)
    try:
        sh = sc.display.shading
        sh.light = "STUDIO"
        sh.color_type = _shading_color_type(spec)
        if sh.color_type == "SINGLE":
            sh.single_color = (0.78, 0.78, 0.78)
        sh.show_cavity = bool(spec.get("cavity", True))
        sh.show_shadows = bool(spec.get("shadows", False))
        sc.display.render_aa = str(spec.get("aa") or "8")
    except (AttributeError, TypeError, ValueError) as e:
        _warn("see.shading", e)


def _see_coverage(bpy, path):
    """alpha>0.5 的像素占比（判空图用）；numpy/图像读取失败给 None，不影响出图。"""
    try:
        import numpy as np
        img = bpy.data.images.load(path, check_existing=False)
        n = int(img.size[0]) * int(img.size[1])
        buf = np.empty(n * 4, dtype=np.float32)
        img.pixels.foreach_get(buf)
        value = round(float((buf[3::4] > 0.5).mean()), 4)
        bpy.data.images.remove(img)
        return value
    except Exception as e:
        _warn("see.coverage", e)  # 覆盖率算不出来不中断出图，但回执里不能当"没算过"
        return None


def _see_restore(bpy, sc, saved, cam, restore_display=True):
    """删临时相机并还原渲染设置；两步各自兜底，还原失败不能盖掉渲染回执。"""
    try:
        if cam is not None:
            cd = getattr(cam, "data", None)
            bpy.data.objects.remove(cam, do_unlink=True)
            if cd is not None and cd.users == 0:
                bpy.data.cameras.remove(cd)
    except Exception as e:
        _warn("see.restore_camera", e)
    try:
        sc.render.engine = saved["engine"]
        sc.render.resolution_x = saved["rx"]
        sc.render.resolution_y = saved["ry"]
        sc.render.resolution_percentage = saved["pct"]
        sc.render.filepath = saved["fp"]
        sc.render.image_settings.file_format = saved["fmt"]
        sc.render.image_settings.color_mode = saved["cm"]
        sc.render.film_transparent = saved["transparent"]
        sc.camera = saved["camera"]
        bpy.context.view_layer.update()
    except Exception as e:
        _warn("see.restore_render_state", e)
    if restore_display:
        _see_restore_display(sc, saved)


def _see_preset_begin(spec, sc):
    """在 `_see_render_setup` 改动 shading 之前快照原始 display.shading。"""
    if not spec.get("preset"):
        return None
    mod = _preset_mod()
    targets = {"shading": sc.display.shading}
    state = mod.begin_preset(spec.get("preset"), "scene", targets)
    return {"state": state, "targets": targets, "apply": None, "mod": mod}


def _see_preset_apply(session):
    result = session["mod"].apply_preset(session["state"], session["targets"])
    session["apply"] = result
    return result


def _see_preset_finish(session, sc, saved):
    """还原（共享快照 + saved 的 render_aa/额外字段）→ 回读校验 → preset 报告。"""
    mod = session["mod"]
    restore_result = mod.restore_preset(session["state"], session["targets"])
    _see_restore_display(sc, saved)
    verify_result = mod.verify_preset(session["state"], session["targets"])
    return mod.preset_report(session["state"], session.get("apply"), restore_result, verify_result)


def _attach_preset_result(out, report):
    """把 preset 报告写进 worker see 回执；失败进 verdict=degraded + 结构 warning。"""
    out["preset"] = report
    if report.get("ok"):
        out["verdict"] = "pass"
        return out
    apply_errors = report.get("apply_errors") or []
    mismatches = (report.get("restored") or {}).get("mismatches") or report.get("mismatches") or []
    first = apply_errors[0] if apply_errors else (mismatches[0] if mismatches else {})
    attr = first.get("attr") if isinstance(first, dict) else None
    code = "preset_apply_failed" if apply_errors else "preset_restore_failed"
    why = ("检视预设未能完全应用：" if apply_errors else "场景 display.shading 还原回读不一致：") + str(attr or "state")
    out["verdict"] = "degraded"
    out["warning"] = {"code": code, "preset": report.get("name"), "why": why,
                    "hint": "检查 worker 场景 display.shading 后重新出图；不要沿用这次的状态",
                    "mismatches": mismatches, "apply_errors": apply_errors,
                    "restore_errors": report.get("restore_errors") or []}
    return out


def _see_camera_missing(e, t0):
    """缺相机（或相机名错）的结构化错误：不静默退回广角。"""
    return {"ok": False, "mode": "workbench-offscreen", "viewpoint": "camera",
            "code": "see_camera_missing", "error": "see_camera_missing: %s" % e,
            "fix": "建一台相机，或改用 viewpoint=viewport / viewpoint=custom；"
                   "worker 不会静默退回广角机位，也不会自动建相机",
            "ms": int((time.time() - t0) * 1000)}


def _see_camera_metric_info(cam):
    """场景相机的标定输入（缺失字段/假对象 → None，让 metrics 诚实给 null）。"""
    try:
        loc = tuple(cam.matrix_world.translation)
        data_cam = cam.data
        return {"location": loc, "lens": float(getattr(data_cam, "lens", 50.0) or 50.0),
                "sensor": float(getattr(data_cam, "sensor_width", 36.0) or 36.0),
                "ortho": str(getattr(data_cam, "type", "") or "").upper() == "ORTHO",
                "ortho_scale": float(getattr(data_cam, "ortho_scale", 0.0) or 0.0)}
    except Exception:
        return None


def _see_success_out(bpy, viewpoint, width, height, path, data, metrics, bbox,
                     t_render_ms, t_read_ms, t0, camera_view=False, cam=None):
    """出图成功回执（含标定/场景 bbox/耗时）；preset 结果由 finally 再挂。"""
    out = {"ok": True, "mode": "workbench-offscreen", "viewpoint": viewpoint, "path": path,
           "png_b64": base64.b64encode(data).decode("ascii"),
           "width": width, "height": height, "bytes": len(data),
           "coverage_estimate": _see_coverage(bpy, path),
           "px_per_mm": metrics["px_per_mm"],
           "visible_threshold_mm": metrics["visible_threshold_mm"],
           "frame_metrics": metrics, "scene_bbox": bbox,
           "ms": int((time.time() - t0) * 1000),
           "t": {"render_ms": t_render_ms, "read_ms": int((time.time() - t_read_ms) * 1000),
                 "total_ms": int((time.time() - t0) * 1000)},
           "engine": "BLENDER_WORKBENCH"}
    if camera_view:
        out["camera"] = str(getattr(cam, "name", ""))
    return out


def _see_scene_bbox(bpy):
    """可见 mesh 的世界 bbox（与 GUI view_impl/diag._scene_bbox 同口径，供标定/告警）。"""
    try:
        from mathutils import Vector
        meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"
                  and not (o.hide_render or o.hide_viewport)]
        if not meshes:
            return None
        pts = []
        for o in meshes:
            for c in o.bound_box:
                p = o.matrix_world @ Vector(c)
                pts.append((p.x, p.y, p.z))
        xs, ys, zs = zip(*pts)
        mn = [min(xs), min(ys), min(zs)]
        mx = [max(xs), max(ys), max(zs)]
        size = [mx[i] - mn[i] for i in range(3)]
        return {"min": [round(v, 4) for v in mn], "max": [round(v, 4) for v in mx],
                "center": [round((mn[i] + mx[i]) / 2.0, 4) for i in range(3)],
                "span": round(max(size), 4), "objects": len(meshes)}
    except Exception as e:
        _warn("see.scene_bbox", e)
        return None


def _see_frame_metrics(spec, width, height, bbox, camera=None):
    """worker 侧像素↔毫米标定（与 GUI _frame_metrics 同公式；缺输入就 None，不猜）。"""
    ppm = None
    focus = None
    try:
        w, h = float(width or 0), float(height or 0)
        if camera:
            loc = camera.get("location")
            lens = float(camera.get("lens") or 50.0)
            sensor = float(camera.get("sensor") or 36.0)
            ortho = bool(camera.get("ortho"))
            ortho_scale = float(camera.get("ortho_scale") or 0.0)
        else:
            loc = spec.get("from")
            lens = float(spec.get("lens") or 50.0)
            sensor = float(spec.get("sensor_width") or 36.0)
            ortho = bool(spec.get("ortho"))
            ortho_scale = float(spec.get("ortho_scale") or 10.0)
        if w > 0:
            if ortho and ortho_scale > 0:
                x_extent = ortho_scale if w >= h else ortho_scale * (w / max(h, 1.0))
                if x_extent > 0:
                    ppm = w / (x_extent * 1000.0)
            else:
                # custom/ROI 用 look_at（目标/ROI 中心）；camera 视角退回场景 bbox 中心。
                c = None
                if not camera:
                    c = spec.get("look_at")
                if c is None and bbox:
                    c = bbox.get("center")
                if loc is not None and c is not None:
                    focus = ((float(loc[0]) - float(c[0])) ** 2 + (float(loc[1]) - float(c[1])) ** 2
                             + (float(loc[2]) - float(c[2])) ** 2) ** 0.5
            if focus and focus > 0 and lens > 0:
                ppm = w / (2.0 * focus * (sensor * 0.5 / lens) * 1000.0)
    except Exception as e:
        _warn("see.frame_metrics", e)
        ppm = None
    if ppm is None:
        return {"px_per_mm": None, "visible_threshold_mm": None, "frame_width_mm": None,
                "focus_distance": None, "ortho": bool(spec.get("ortho")),
                "ortho_scale": spec.get("ortho_scale"), "clip_start": spec.get("clip_start")}
    return {"px_per_mm": round(float(ppm), 4), "visible_threshold_mm": round(4.5 / float(ppm), 3),
            "frame_width_mm": round(1000.0 / (float(ppm) / max(1.0, float(width))), 2),
            "focus_distance": round(focus, 6) if focus else None,
            "ortho": bool(spec.get("ortho")), "ortho_scale": spec.get("ortho_scale"),
            "clip_start": spec.get("clip_start")}
