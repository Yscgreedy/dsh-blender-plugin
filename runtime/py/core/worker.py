# -*- coding: utf-8 -*-
"""DSH 热无头 worker —— 常驻的 blender -b 进程，接受代码片段并复用同一个 Blender 会话。

addon 的 socket 服务在 background 模式下不启动，所以"socket 通道"= 必须 GUI、"headless"= 每次冷启动；
本 worker 把阻塞 accept 循环跑在主线程（无头下 bpy.app.timers 不触发），复用持久内核 K。
    blender.exe -b --factory-startup --python worker.py -- --port 9879 --gpu auto

协议（换行分帧 JSON）：请求 {"id","op":"ping|exec|status|see|watch|reset|checkpoint|revert|relocate|checkpoints|shutdown",...}；
应答 {"id","ok","ms","stdout","stderr","result"}；脚本 print("HEADLESS {json}") 解析成 result。
串行语义：一次只处理一个请求；长代码会占住 worker（"热"的代价，也是安全的来源）。
"""

import array
import base64
import hashlib
import io
import json
import os
import re
import socket
import sys
import tempfile
import time
import traceback
_CORE_DIR = os.path.dirname(os.path.abspath(__file__))
if _CORE_DIR not in sys.path:
    sys.path.insert(0, _CORE_DIR)
if "dsh_kernel_boot" not in sys.modules:
    import kernel_boot as _kernel_boot
    sys.modules["dsh_kernel_boot"] = _kernel_boot
from dsh_kernel_boot import ensure_kernel, kernel_or_none

WORKER_VERSION = 2
_started = time.time()
_calls = 0
_errors = 0
_boot_info = None
_seq = 0
_FRAMING = None


def _j(o):
    return json.dumps(o, ensure_ascii=False, default=str)


def _warn(where, exc, warnings=None):
    """关键路径的显式诊断：stderr 一行（可并入回执 warnings），不让异常无声消失。"""
    text = ("%s: %s" % (type(exc).__name__, exc) if isinstance(exc, BaseException) else str(exc))[:240]
    try:
        sys.stderr.write("DSH_WORKER_WARN %s %s\n" % (where, text))
        sys.stderr.flush()
    except (OSError, ValueError):
        pass  # 诊断写不出去时不能反过来打断关键路径
    if warnings is not None:
        warnings.append({"where": where, "error": text})
    return text


def _with_store_warnings(res, store):
    """存储层读清单/兼容目录的告警并入回执：损坏的 manifest 必须可见。"""
    if store.warnings:
        res["warnings"] = list(store.warnings)
    return res


def _arg(name, default=None):
    argv = sys.argv
    if name in argv:
        i = argv.index(name)
        if i + 1 < len(argv):
            return argv[i + 1]
    return default


def _kernel_bootstrap():
    K = ensure_kernel()
    import bpy, math, mathutils
    K.bpy = bpy
    K.math = math
    K.mathutils = mathutils
    return K


def _engine_setup(gpu_mode, engine="eevee"):
    """默认 EEVEE + 光追；engine='cycles' 走 OptiX 设备前导；'keep' 不动。"""
    import bpy
    info = {"engine_mode": engine, "gpu_mode": gpu_mode}
    try:
        import gpu
        info["backend"] = gpu.platform.backend_type_get()
        info["renderer"] = gpu.platform.renderer_get()
    except Exception as e:
        info["backend"] = "n/a: %s" % str(e)[:60]
    sc = bpy.context.scene
    info["before"] = {"engine": sc.render.engine}
    if engine in ("keep", "workbench", "none"):
        if engine == "workbench":
            try:
                sc.render.engine = "BLENDER_WORKBENCH"
                try:
                    sc.display.shading.light = "STUDIO"
                    sc.display.shading.show_cavity = True
                except (AttributeError, TypeError, ValueError) as e:
                    _warn("engine.workbench_shading", e)
            except Exception as e:
                info["engine_set_err"] = str(e)[:120]
        info.update({"ok": True, "skipped": engine != "workbench", "configured": engine,
                     "after": {"engine": sc.render.engine}, "fell_back_to_cpu": False})
        return info
    if engine == "cycles":
        info.update(_gpu_setup(gpu_mode))
        try:
            sc.render.engine = "CYCLES"
            if info.get("configured"):
                sc.cycles.device = "GPU"
        except Exception as e:
            info["engine_set_err"] = str(e)[:80]
        info["after"] = {"engine": sc.render.engine}
        return info
    ee = getattr(sc, "eevee", None)
    try:
        sc.render.engine = "BLENDER_EEVEE_NEXT" if (4, 2, 0) <= bpy.app.version < (5, 0, 0) else "BLENDER_EEVEE"
        if ee is not None:
            if hasattr(ee, "use_raytracing"):
                ee.use_raytracing = True
            if hasattr(ee, "ray_tracing_method"):
                try:
                    ee.ray_tracing_method = "SCREEN"
                except (AttributeError, TypeError, ValueError) as e:
                    _warn("engine.ray_tracing_method", e)
            if hasattr(ee, "use_shadows"):
                ee.use_shadows = True
            for attr, val in (("shadow_ray_count", 2), ("shadow_step_count", 8)):
                if hasattr(ee, attr):
                    try:
                        setattr(ee, attr, val)
                    except (AttributeError, TypeError, ValueError) as e:
                        _warn("engine.eevee_attr.%s" % attr, e)
            cur = getattr(ee, "taa_render_samples", 64) or 64
            if hasattr(ee, "taa_render_samples") and cur < 64:
                ee.taa_render_samples = 64
        info["configured"] = "eevee-rt" if (ee is not None and getattr(ee, "use_raytracing", False)) else "eevee"
        info["ok"] = True
    except Exception as e:
        info["ok"] = False
        info["error"] = "%s: %s" % (type(e).__name__, str(e)[:120])
    info["after"] = {"engine": sc.render.engine, "rt": getattr(ee, "use_raytracing", None),
                     "samples": getattr(ee, "taa_render_samples", None)}
    info["fell_back_to_cpu"] = False
    return info


def _gpu_setup(mode):
    """mode: auto / true / false —— 与插件侧 GPU_PRELUDE 同语义"""
    import bpy
    info = {"mode": mode, "errors": []}
    if str(mode).lower() in ("false", "off", "none", "0"):
        info.update({"skipped": True, "ok": True})
        return info
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
    except Exception as e:
        info.update({"ok": False, "error": "no cycles prefs: %s" % e})
        return info
    sc = bpy.context.scene

    def snap():
        try:
            devs = [d.name for d in prefs.devices if d.use and d.type != "CPU"]
        except (AttributeError, TypeError, RuntimeError) as e:
            _warn("gpu.snap_devices", e)
            devs = []
        return {"device_type": prefs.compute_device_type, "scene_device": getattr(sc.cycles, "device", None), "gpu_enabled": devs}

    info["before"] = snap()
    if info["before"]["device_type"] == "NONE" or not info["before"]["gpu_enabled"]:
        for t in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
            try:
                prefs.compute_device_type = t
                prefs.get_devices()
                if [d for d in prefs.devices if d.type != "CPU"]:
                    for d in prefs.devices:
                        d.use = (d.type != "CPU")
                    try:
                        sc.cycles.device = "GPU"
                    except (AttributeError, TypeError, RuntimeError) as e:
                        _warn("gpu.scene_device", e)
                    info["configured"] = t
                    break
            except Exception as e:
                info["errors"].append("%s: %s" % (t, str(e)[:80]))
                continue
        else:
            info["configured"] = None
            info["error"] = "no GPU backend available"
    info["after"] = snap()
    a = info["after"]
    info["fell_back_to_cpu"] = bool(a["device_type"] == "NONE" or not a["gpu_enabled"])
    info["ok"] = (not info["fell_back_to_cpu"]) or (str(mode).lower() not in ("true", "required"))
    return info


def _run_boot(path):
    """执行 engine 拼好的启动前导（KERNEL_BOOTSTRAP + preload 模块源码）。

    不跑这段，热会话里的 K.dsh_audit_api 等一律 AttributeError；engine 在 spawn 前把前导写到
    --boot 指定的 .py，这里在 ready 之前 exec 一次。
    """
    global _boot_info
    if not path or not os.path.exists(str(path)):
        _boot_info = {"ok": True, "skipped": True}
        return _boot_info
    K = _kernel_bootstrap()
    out, err = io.StringIO(), io.StringIO()
    ok, errmsg, tb = True, None, None
    ns = {"K": K, "bpy": K.bpy, "math": K.math, "mathutils": K.mathutils,
          "Vector": K.mathutils.Vector, "__name__": "__main__", "__file__": str(path)}
    try:
        import contextlib
        src = open(str(path), "r", encoding="utf-8").read()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exec(compile(src, str(path), "exec"), ns)
    except Exception as e:
        ok = False
        errmsg = "%s: %s" % (type(e).__name__, e)
        tb = traceback.format_exc()
        _warn("boot.exec", e)
    _boot_info = {"ok": ok, "path": str(path), "stdout": out.getvalue()[-2000:],
                  "stderr": err.getvalue()[-2000:], "error": errmsg,
                  "traceback": (tb or "")[-2000:],
                  "kernel_modules": sorted([a for a in dir(K) if a.startswith("dsh_") and a.endswith("_api")])}
    return _boot_info


def _frame_dir():
    return str(_arg("--frame-dir", None) or os.environ.get("DSH_WORKER_FRAME_DIR") or tempfile.gettempdir())


def _framing():
    """按 __file__ 加载同目录的 framing.py（纯取景数学，不 import bpy）。

    worker 由 `blender -b --python <abs>/worker.py` 启动，sys.path 里不保证有本目录；
    用 importlib 按路径加载，既不污染 sys.path，也不依赖宿主 preload。
    """
    global _FRAMING
    if _FRAMING is not None:
        return _FRAMING
    import importlib.util
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "framing.py")
    spec = importlib.util.spec_from_file_location("dsh_worker_framing", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("取景模块缺失：%s" % path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    _FRAMING = mod
    return mod


def _fit_requested(spec):
    """spec.fit 是否真的要求自动取景（false/none/0/空串都按未请求处理）。"""
    fit = spec.get("fit")
    if fit is None or fit is False:
        return False
    if isinstance(fit, str) and fit.strip().lower() in ("", "false", "none", "off", "0"):
        return False
    return True


def _fit_bbox(kind):
    """fit=object|scene|<对象名> → (bbox_min, bbox_max, 对象名列表)。

    与 GUI 通道 view.py:_fit_objects 同语义；世界角点用 matrix_world @ bound_box
    （含物体变换；修改器求值后的包围盒不保证）。
    """
    import bpy
    from mathutils import Vector
    scene_meshes = [o for o in bpy.context.scene.objects
                    if o.type == "MESH" and not (o.hide_render or o.hide_viewport)]
    key = str(kind).strip().lower()
    if isinstance(kind, (list, tuple)):
        names = [str(n).strip() for n in kind if str(n).strip()]
        if not names:
            raise ValueError("fit 对象列表为空")
        objs = []
        for name in names:
            ob = bpy.data.objects.get(name)
            if ob is None:
                raise ValueError("bpy.data.objects 里没有 %r" % name)
            objs.append(ob)
    elif key in ("true", "auto", "object", "selected"):
        objs = [o for o in bpy.context.selected_objects if o.type == "MESH"] or scene_meshes
    elif key == "scene":
        objs = scene_meshes
    else:
        ob = bpy.data.objects.get(str(kind))
        if ob is None:
            raise ValueError("bpy.data.objects 里没有 %r" % str(kind))
        objs = [ob]
    if not objs:
        raise ValueError("没有可框的 mesh（选中为空且场景没有可见 mesh）")
    pts = []
    for ob in objs:
        try:
            mw = ob.matrix_world
            for c in ob.bound_box:
                pts.append(mw @ Vector((c[0], c[1], c[2])))
        except (AttributeError, TypeError, ValueError) as e:
            _warn("see.fit_bbox", e)
            continue
    if not pts:
        raise ValueError("对象没有可用的 bound_box")
    box = _framing().bbox_of_points(pts)
    if box is None:
        raise ValueError("世界角点为空")
    return box[0], box[1], [str(getattr(o, "name", "")) for o in objs]


def _with_fit(out, fit_info, note):
    """把取景回执挂到结果上（fit 生效 / 失败 / 未请求三态都不丢 note）。"""
    if fit_info is not None:
        out["fit"] = fit_info  # 生效或失败的取景回执（含 applied / bbox / error）
    if note:
        out["note"] = note
    return out


def _see_fit(spec, width, height):
    """fit 只补缺失的 from/look_at（和 ortho 的 ortho_scale），返回 (fit_info, note)。

    显式 from/look_at 优先；失败不抛：note 说明退回了哪套机位，渲染继续。
    """
    if not _fit_requested(spec):
        return None, None
    try:
        bb_min, bb_max, names = _fit_bbox(spec.get("fit"))
        view = _framing().fit_view(
            bb_min, bb_max, aspect=float(width) / float(height),
            lens_mm=float(spec.get("lens") or 50.0),
            margin=float(spec.get("fit_margin") or 1.15),
            ortho=bool(spec.get("ortho")), ortho_scale=spec.get("ortho_scale"))
        applied = []
        if not spec.get("from"):
            spec["from"] = view["from"]
            applied.append("from")
        if not spec.get("look_at"):
            spec["look_at"] = view["look_at"]
            applied.append("look_at")
        if bool(spec.get("ortho")) and not spec.get("ortho_scale") and view.get("ortho_scale"):
            spec["ortho_scale"] = view["ortho_scale"]
            applied.append("ortho_scale")
        info = {"kind": str(spec.get("fit")), "objects": names[:40],
                "bbox": {"min": [round(float(v), 6) for v in bb_min],
                         "max": [round(float(v), 6) for v in bb_max]},
                "applied": applied}
        return info, None
    except Exception as e:
        # 取景失败不是渲染失败：默认机位仍会出图，但必须把原因写进回执。
        note = "fit=%s 未生效（%s: %s）；已退回%s" % (
            spec.get("fit"), type(e).__name__, str(e)[:160],
            "显式 from/look_at" if (spec.get("from") and spec.get("look_at")) else "默认机位")
        return {"kind": str(spec.get("fit")), "applied": [],
                "error": "%s: %s" % (type(e).__name__, e)}, note


def _shading_color_type(spec):
    """shading 枚举的第二道防线：大小写不敏感，小写 material 不能退化成 SINGLE 灰模。
    第一道防线在 src/tools/see/validate.ts；这里兜住直接调 /worker 的调用方。
    Workbench 的 color_type 只区分材质色与单色，其余文档枚举按单色出图。
    """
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


def _see_restore_display(sc, saved):
    """display.shading / render_aa 也是渲染设置：不还原会让下一次 see 继承上一次的着色。"""
    keep = (saved or {}).get("display") or {}
    disp = getattr(sc, "display", None)
    sh = getattr(disp, "shading", None)
    for attr in ("light", "color_type", "single_color", "show_cavity", "show_shadows", "render_aa"):
        value, target = keep.get(attr), disp if attr == "render_aa" else sh
        if value is None or target is None:
            continue
        try:
            setattr(target, attr, tuple(value) if attr == "single_color" else value)
        except (AttributeError, TypeError, ValueError) as e:
            _warn("see.restore." + attr, e)


def _see_saved(sc):
    """渲染前快照：成功和失败都要还原（worker 是常驻进程，场景状态不能漏）。"""
    disp = getattr(sc, "display", None)
    sh = getattr(disp, "shading", None)
    display = {k: getattr(sh, k, None) for k in
               ("light", "color_type", "show_cavity", "show_shadows")}
    display["single_color"] = tuple(getattr(sh, "single_color", ()) or ()) or None
    display["render_aa"] = getattr(disp, "render_aa", None)
    return {"engine": sc.render.engine, "rx": sc.render.resolution_x, "ry": sc.render.resolution_y,
            "pct": sc.render.resolution_percentage, "fp": sc.render.filepath, "camera": sc.camera,
            "fmt": sc.render.image_settings.file_format, "cm": sc.render.image_settings.color_mode,
            "transparent": bool(getattr(sc.render, "film_transparent", False)),
            "display": display}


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


def _see_restore(bpy, sc, saved, cam):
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
    _see_restore_display(sc, saved)  # 自己兜底：还原失败不能盖掉渲染回执


def _see(spec=None):
    """无头离屏 see：临时机位或场景相机 + bpy.ops.render.render + Workbench。

    viewpoint=camera：用场景相机（sc.camera 或 camera=<相机名>）出图；没有相机直接回
    code=see_camera_missing —— 禁止静默退回广角（那会让"相机视角"得到另一张图）。
    其余视角是临时相机 + from/look_at。fit=object|scene|<对象名>：按对象世界 bbox 自动
    取景（数学在 framing.py）；显式 from/look_at 优先，fit 只补缺失项；fit 失败不抛，
    退回默认机位并在回执里留 note/error。
    """
    global _seq
    import bpy
    try:
        from mathutils import Vector
    except (ImportError, AttributeError):
        Vector = None
    spec = dict(spec or {})
    width = max(64, min(1600, int(spec.get("width") or spec.get("max_size") or 560)))
    height = max(64, min(1600, int(spec.get("height") or max(120, round(width * 9.0 / 16.0)))))
    viewpoint = str(spec.get("viewpoint") or "").strip().lower() or "viewport"
    camera_view = viewpoint == "camera"
    fit_info, note = (None, None)
    if not camera_view:
        fit_info, note = _see_fit(spec, width, height)
        if not spec.get("from"):
            spec["from"] = [7, -7, 5]
        if not spec.get("look_at"):
            spec["look_at"] = [0, 0, 1]
    sc = bpy.context.scene
    saved = _see_saved(sc)
    cam = None
    t0 = time.time()
    try:
        if camera_view:
            try:
                cam = _see_scene_camera(bpy, sc, spec)
            except LookupError as e:  # 禁止静默退回广角：结构化错误让调用方能分支
                return {"ok": False, "mode": "workbench-offscreen", "viewpoint": "camera",
                        "code": "see_camera_missing", "error": "see_camera_missing: %s" % e,
                        "fix": "建一台相机，或改用 viewpoint=viewport / viewpoint=custom；"
                               "worker 不会静默退回广角机位，也不会自动建相机",
                        "ms": int((time.time() - t0) * 1000)}
            sc.camera = cam  # saved["camera"] 存了原值，finally 还原
        else:
            cam = _see_camera(bpy, sc, spec, Vector)
        _seq += 1
        path = os.path.join(_frame_dir(), "dsh_see_%d_%d.png" % (os.getpid(), _seq))
        _see_render_setup(sc, spec, width, height, path)
        _t_render = time.time()
        bpy.ops.render.render(write_still=True)
        _t_render_ms = int((time.time() - _t_render) * 1000)
        _t_read = time.time()
        data = open(path, "rb").read()
        out = {"ok": True, "mode": "workbench-offscreen", "viewpoint": viewpoint, "path": path,
               "png_b64": base64.b64encode(data).decode("ascii"),
               "width": width, "height": height, "bytes": len(data),
               "coverage_estimate": _see_coverage(bpy, path),
               "ms": int((time.time() - t0) * 1000),
               "t": {"render_ms": _t_render_ms, "read_ms": int((time.time() - _t_read) * 1000),
                     "total_ms": int((time.time() - t0) * 1000)},
               "engine": "BLENDER_WORKBENCH"}
        if camera_view:
            out["camera"] = str(getattr(cam, "name", ""))
        return _with_fit(out, fit_info, note)
    except Exception as e:
        out = {"ok": False, "mode": "workbench-offscreen", "error": "%s: %s" % (type(e).__name__, e),
               "traceback": traceback.format_exc()[-2000:], "ms": int((time.time() - t0) * 1000)}
        return _with_fit(out, fit_info, note)
    finally:
        # camera 视角借用的是场景相机（不是临时相机）：删了会毁场景
        _see_restore(bpy, sc, saved, None if camera_view else cam)


def _watch(spec=None):
    """无头帧序列观察：可选先跑 code，再逐帧 Workbench 离屏 see，回逐帧 hash + ≤6 帧图。"""
    import bpy
    import hashlib
    spec = dict(spec or {})
    t0 = time.time()
    sh = {"width": 420, "height": 236}
    for k in ("width", "height", "from", "look_at", "ortho", "ortho_scale", "lens", "shading",
              "fit", "fit_margin", "viewpoint", "camera"):
        if spec.get(k) is not None:
            sh[k] = spec.get(k)
    out = {"ok": True, "mode": "workbench-offscreen-watch", "code": None,
           "frames": [], "picks": [], "distinct": 0, "changed": False, "static_render": False}
    saved_frame = int(getattr(bpy.context.scene, "frame_current", 1) or 1)
    shots = []
    try:
        if spec.get("code"):
            cr = _exec(str(spec.get("code")), int(spec.get("code_timeout_ms") or 60000))
            out["code"] = {"ok": bool(cr.get("ok")), "ms": cr.get("ms"), "error": cr.get("error"),
                           "result": cr.get("result"), "stdout": (cr.get("stdout") or "")[-800:]}
        seconds = max(0.2, min(20.0, float(spec.get("seconds") or 2.0)))
        fps = max(0.5, min(8.0, float(spec.get("fps") or 4.0)))
        total = int(max(1, min(32, int(spec.get("max_frames") or round(seconds * fps)))))
        sc = bpy.context.scene
        raw = spec.get("frames")
        frames = []
        if isinstance(raw, list) and raw:
            for x in raw:
                try:
                    frames.append(int(x))
                except (TypeError, ValueError) as e:
                    _warn("watch.frame", e)
        elif spec.get("frame_start") is not None or spec.get("frame_end") is not None:
            fs = int(spec.get("frame_start") if spec.get("frame_start") is not None else sc.frame_start)
            fe = int(spec.get("frame_end") if spec.get("frame_end") is not None else sc.frame_end)
            if fe < fs:
                fs, fe = fe, fs
            step = max(1, (fe - fs + 1) // max(1, total))
            frames = list(range(fs, fe + 1, step))[:total]
        if not frames:
            try:
                has_anim = bool(getattr(sc, "animation_data", None)) or any(
                    getattr(o, "animation_data", None) for o in bpy.data.objects)
                fs, fe = int(sc.frame_start), int(sc.frame_end)
                if has_anim and fe > fs:
                    step = max(1, (fe - fs + 1) // max(1, total))
                    frames = list(range(fs, fe + 1, step))[:total]
            except (AttributeError, TypeError, ValueError) as e:
                _warn("watch.frame_range", e)
        if not frames:
            frames = [int(getattr(sc, "frame_current", 1) or 1)] * total
            out["static_render"] = True
        if len(frames) > total:
            frames = [frames[int(round(k * (len(frames) - 1) / max(1, total - 1)))] for k in range(total)]
        for i, f in enumerate(frames):
            try:
                bpy.context.scene.frame_set(int(f))
            except (RuntimeError, TypeError, ValueError) as e:
                _warn("watch.frame_set", e)
            r = _see(sh)
            if not r.get("ok"):
                out["frames"].append({"i": i, "frame": f, "ok": False, "error": r.get("error"), "code": r.get("code"), "ms": r.get("ms")})
                continue
            if r.get("note") and not out.get("note"):
                out["note"] = r["note"]  # fit 没生效：逐帧照出，但整段回执只报一次原因
            png = str(r.get("png_b64") or "")
            try:
                digest = hashlib.md5(base64.b64decode(png)).hexdigest()[:12]
            except (TypeError, ValueError):
                digest = "BAD"  # 回执里是显式 BAD，不冒充正常帧
            out["frames"].append({"i": i, "frame": f, "ok": True, "ms": r.get("ms"),
                                  "hash": digest, "width": r.get("width"), "height": r.get("height"),
                                  "path": r.get("path"), "coverage": r.get("coverage_estimate")})
            shots.append({"frame": f, "hash": digest, "png_b64": png, "path": r.get("path")})
        hashes = [s["hash"] for s in shots]
        out["distinct"] = len(set(hashes))
        out["changed"] = out["distinct"] > 1
        picks = shots if len(shots) <= 6 else [shots[int(round(k * (len(shots) - 1) / 5))] for k in range(6)]
        for p in picks:
            out["picks"].append({"frame": p.get("frame"), "hash": p.get("hash"),
                                 "path": p.get("path"), "png_b64": p.get("png_b64")})
        out["sampled"] = len(shots)
        out["requested"] = len(frames)
        out["ms"] = int((time.time() - t0) * 1000)
        return out
    except Exception as e:
        out.update({"ok": False, "error": "%s: %s" % (type(e).__name__, e),
                    "traceback": traceback.format_exc()[-2000:], "ms": int((time.time() - t0) * 1000)})
        return out
    finally:
        try:
            bpy.context.scene.frame_set(saved_frame)
        except (RuntimeError, TypeError, ValueError) as e:
            _warn("watch.frame_restore", e)


def _reset():
    """清场景/材质/相机，保留 K（preload 模块 API 还在）。批量白模之间用。"""
    import bpy
    try:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        return {"ok": True, "objects": len(bpy.data.objects),
                "note": "场景已重置；K 保留（preload 模块 API 仍在），渲染设置按空场景默认"}
    except Exception as e:
        return {"ok": False, "error": "%s: %s" % (type(e).__name__, e),
                "traceback": traceback.format_exc()[-1200:]}


# ---------------------------------------------------------------- 7) checkpoint / revert （痛点8）
# worker 是常驻进程，天然有"当前场景"——这里给它一个文件级 checkpoint 栈：
#   {"op":"checkpoint","spec":{"label":"s2"}}  → 存 <dir>/NN_s2.blend 并记账
#   {"op":"revert","spec":{"label":"s1"|"last"}} → 读回该档（同一进程内生效）
# 保存用 copy=True（worker 自己的 filepath 不被改写）；目录布局/清单/查找/回收全部来自
# core/snapshots.py，与 blender_session(action="txn") 的 <out_dir>/snapshots 是同一份存储层。

_CHECKPOINTS = []   # 兼容缓存：最近一次读到的合并视图（真源永远在磁盘清单里）


def _snapshots():
    """唯一存储层（core/snapshots.py）——按文件路径加载（exec 注入无 __package__，不能用相对导入）；
    txn.py 用同一条路径，两边拿到同一个 sys.modules["dsh_snapshots"]。
    """
    mod = sys.modules.get("dsh_snapshots")
    if mod is not None:
        return mod
    import importlib.util
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "snapshots.py")
    spec = importlib.util.spec_from_file_location("dsh_snapshots", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("回退点存储层缺失：%s" % path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["dsh_snapshots"] = mod
    spec.loader.exec_module(mod)
    return mod


def _checkpoint_store(spec=None):
    """worker 侧视图：主目录 = 自己的 dsh-checkpoints（唯一写点）+ 只读兼容 txn 的 snapshots。"""
    snap = _snapshots()
    spec = dict(spec or {})
    primary = snap.worker_dir(spec.get("dir"), frame_dir=_frame_dir())
    out_dir = str(getattr(kernel_or_none(), "out_dir", None) or "")
    return snap.Store(primary, legacy=[snap.txn_dir(out_dir or None)], source="worker")


def _ck_load(d, store=None):
    """把合并视图读进 _CHECKPOINTS（回执的 count 与 last 都按它算）。"""
    global _CHECKPOINTS
    store = store or _checkpoint_store({"dir": d})
    _CHECKPOINTS = store.rows()
    return _CHECKPOINTS


def _checkpoint(spec=None):
    import bpy
    snap = _snapshots()
    spec = dict(spec or {})
    t0 = time.time()
    store = _checkpoint_store(spec)
    d = store.primary
    label = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(spec.get("label") or spec.get("name") or "")).strip("._")
    if not label:
        label = "%02d_ck" % store.next_seq()
    attempted = {"path": ""}

    def _saver(path):
        attempted["path"] = path
        bpy.ops.wm.save_as_mainfile(filepath=path, check_existing=False, copy=True)

    try:
        rec = store.write(label, _saver, objects=len(bpy.data.objects),
                          origin=(bpy.data.filepath or None))
    except Exception as e:
        _warn("checkpoint.save", e)
        return _with_store_warnings({"ok": False, "error": "%s: %s" % (type(e).__name__, e), "dir": d,
                                     "path": attempted["path"], "traceback": traceback.format_exc()[-1200:]}, store)
    _ck_load(d, store)
    return _with_store_warnings({"ok": True, "mode": "file-checkpoint", "dir": d, "checkpoint": rec,
                                 "count": len(_CHECKPOINTS), "ms": int((time.time() - t0) * 1000),
                                 "revert": 'op=revert label="%s"' % rec["label"],
                                 "store": "unified", "dirs": store.dirs(),
                                 "manifest": os.path.join(d, snap.MANIFEST_NAME)}, store)


def _revert(spec=None):
    """回滚到 checkpoint，并把**工作文件**放回原路径。

    open_mainfile(checkpoint) 会把 bpy.data.filepath 改成 AppData 下的快照副本，且它只读
    （Blender 5.3 实测），所以这里显式 save_as_mainfile 回写原文件，并先留 pre_revert 备份；
    原文件不可回写时如实报 file_changed=true + relocate。
    """
    import bpy
    snap = _snapshots()
    spec = dict(spec or {})
    t0 = time.time()
    store = _checkpoint_store(spec)
    d = store.primary
    # 查找 + 落盘校验走统一存储层：找不到 / 文件没了都是结构化错误，不静默当"回过了"
    rec, err = store.resolve_for_restore(spec.get("label") or spec.get("name") or spec.get("checkpoint"),
                                         "没有匹配的 checkpoint", "checkpoint 文件已不在磁盘：%s",
                                         extra={"dir": d})
    if err:
        # 旧回执用 known 列可用档位；统一层给的是 have —— 两个键都留着，不打断已有读者
        err.setdefault("known", err.get("have"))
        return _with_store_warnings(err, store)
    path = str(rec.get("path") or "")
    before_file = bpy.data.filepath or None
    opened = snap.open_snapshot(rec, lambda p: bpy.ops.wm.open_mainfile(filepath=p))
    if opened.get("ok") is not True:
        return _with_store_warnings({"ok": False, "error": opened.get("error"),
                                     "error_code": opened.get("error_code"), "path": path,
                                     "traceback": traceback.format_exc()[-1200:]}, store)
    _kernel_bootstrap()
    target = str(rec.get("file") or before_file or "") or None
    backup = relocate_error = None
    if target and os.path.normcase(os.path.abspath(target)) != os.path.normcase(os.path.abspath(path)):
        try:
            if os.path.isfile(target):
                seq = store.next_seq()
                backup = store.copy_in(target, "pre_revert_%02d" % seq,
                                       filename="%02d_pre_revert_%s" % (seq, os.path.basename(target)),
                                       kind="pre_revert_backup", origin=target)["path"]
            bpy.ops.wm.save_as_mainfile(filepath=target, copy=False)
        except Exception as e:
            _warn("revert.relocate", e)
            relocate_error = "%s: %s" % (type(e).__name__, e)
    file_after = bpy.data.filepath or None
    _ck_load(d, store)
    return _with_store_warnings({"ok": True, "mode": "file-revert", "restored_from": rec, "path": path,
                                 "file_before": before_file, "file": file_after,
                                 "file_changed": bool(file_after != before_file),
                                 "relocated": bool(target and file_after and os.path.normcase(os.path.abspath(file_after)) == os.path.normcase(os.path.abspath(target))),
                                 "backup": backup, "relocate_error": relocate_error,
                                 "next_save_goes_to": file_after, "objects": len(bpy.data.objects),
                                 "count": len(_CHECKPOINTS), "ms": int((time.time() - t0) * 1000),
                                 "store": "unified", "dirs": store.dirs()}, store)


def _relocate(spec=None):
    """把 worker 的工作文件显式指到 spec.file（内容不变，写盘一次）。"""
    import bpy
    spec = dict(spec or {})
    target = str(spec.get("file") or spec.get("path") or "").strip()
    if not target:
        return {"ok": False, "error": "relocate 需要 file=<目标 .blend>"}
    target = os.path.abspath(target)
    parent = os.path.dirname(target)
    if parent and not os.path.isdir(parent):
        return {"ok": False, "error": "目标目录不存在：%s" % parent, "file": target}
    before = bpy.data.filepath or None
    try:
        if spec.get("save") is False:
            return {"ok": False, "error": "bpy.data.filepath 是只读的（Blender 5.3）；要换工作文件必须写盘一次",
                    "file_before": before, "file": before}
        bpy.ops.wm.save_as_mainfile(filepath=target, copy=False)
    except Exception as e:
        return {"ok": False, "error": "%s: %s" % (type(e).__name__, e),
                "traceback": traceback.format_exc()[-1200:], "file": before}
    file_after = bpy.data.filepath or None
    return {"ok": True, "mode": "relocate", "file_before": before, "file": file_after,
            "next_save_goes_to": file_after, "objects": len(bpy.data.objects)}


def _checkpoints(spec=None):
    snap = _snapshots()
    spec = dict(spec or {})
    store = _checkpoint_store(spec)
    d = store.primary
    out = [dict(r, exists=bool(r.get("exists"))) for r in _ck_load(d, store)]
    res = {"ok": True, "mode": "file-checkpoints", "dir": d, "count": len(out),
           "stack": out, "last": out[-1] if out else None,
           "revert": 'op=revert label="%s"' % (out[-1].get("label") if out else ""),
           "store": "unified", "dirs": store.dirs(),
           "manifest": os.path.join(d, snap.MANIFEST_NAME)}
    return _with_store_warnings(res, store)


def _purge_modules(prefixes):
    """热重载：按前缀清 sys.modules（改过的用户模块在热会话里会命中旧代码）"""
    import sys as _s, importlib as _i
    _i.invalidate_caches()
    pre = [str(p) for p in (prefixes or []) if str(p)]
    purged = []
    for _n, _m in list(_s.modules.items()):
        if pre and any(_n == p or _n.startswith(p + ".") for p in pre) and not _n.startswith("bpy"):
            _s.modules.pop(_n, None)
            purged.append(_n)
    return purged


def _load_action_helper(K):
    """把 K.action_fcurves 补齐：没有 preload 时最小 K 没有分层 action 助手。

    按路径懒加载同目录 kit.py 一次，再把 helper 镜像到 K 上（失败走 _warn，不静默）。
    """
    try:
        if getattr(K, "action_fcurves", None) is not None:
            return
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "kit.py")
        with open(path, encoding="utf-8") as fh:
            src = fh.read()
        exec(compile(src, path, "exec"), {"__name__": "dsh_kit_worker", "__file__": path})
        fn = getattr(getattr(K, "dsh_kit", None), "action_fcurves", None)
        if fn is not None:
            K.action_fcurves = fn
    except (OSError, SyntaxError, AttributeError, TypeError, ImportError) as e:
        _warn("exec.kit_helper", e)


DIGEST_ALGO = "sha256:12"
DIGEST_MAX_FLOATS = 600000  # 顶点坐标最多哈希 20 万个顶点；超过只哈希拓扑+尺寸并标 truncated


def _kit_source():
    """本进程的 K 从哪来：boot（engine 拼的前导）| boot-degraded | bootstrap（最小内核）。"""
    info = _boot_info or {}
    if info.get("skipped"):
        return "bootstrap"
    if info.get("ok") is False:
        return "boot-degraded"
    return "boot"


def _hash_mesh(ob, h, info, domains, budget):
    """网格域：拓扑 +（预算内的）顶点坐标；超预算只哈希尺寸并标 truncated。"""
    data = getattr(ob, "data", None)
    if ob.type != "MESH" or data is None:
        return budget
    info["meshes"] += 1
    if "mesh" not in domains:
        domains.append("mesh")
    try:
        nv, npoly, ne = len(data.vertices), len(data.polygons), len(data.edges)
        info["verts"] += nv
        info["faces"] += npoly
        h.update(("T|%d|%d|%d" % (nv, npoly, ne)).encode("utf-8"))
        # UV layout is content too: unwrap changes nothing else (field 反馈 4).
        uv = getattr(data, "uv_layers", None)
        active = getattr(uv, "active", None)
        if active is not None:
            uvdata = active.data
            step = max(1, len(uvdata) // 2000)
            h.update(("G|%d" % len(uvdata)).encode("utf-8"))
            for i in range(0, len(uvdata), step):
                try:
                    uv_c = uvdata[i].uv
                    h.update(("%.5f,%.5f;" % (uv_c.x, uv_c.y)).encode("utf-8"))
                except (AttributeError, TypeError, ValueError) as e:
                    _warn("digest.uv", e)
                    break
        if budget > 0 and nv * 3 <= budget:
            co = array.array("f", [0.0]) * (nv * 3)
            data.vertices.foreach_get("co", co)
            h.update(co.tobytes())
            return budget - nv * 3
        info["truncated"] = True
        dims = [round(float(v), 6) for v in getattr(ob, "dimensions", [])]
        h.update(("B|" + ",".join(str(v) for v in dims)).encode("utf-8"))
    except Exception as e:
        info["truncated"] = True
        h.update(("E|" + str(e)[:120]).encode("utf-8"))
    return budget


def _sock_value(sock):
    """插座的 default_value → 可哈希标量/元组；不是所有插座都有值。"""
    try:
        val = getattr(sock, "default_value", None)
    except (AttributeError, ReferenceError):
        return None
    if val is None:
        return None
    try:
        return tuple(round(float(x), 5) for x in val)
    except TypeError:
        try:
            return round(float(val), 5)
        except (TypeError, ValueError):
            return str(val)[:80]


def _hash_node_tree(nt, h, depth=0, seen=None, kind="gn"):
    """节点树结构 + 节点输入值 + 连线；GN/材质/合成器共用（只改一个 socket 值也要 changed）。

    成本控制：按 as_pointer() 去重；材质树 >80 / GN 树 >400 节点只哈希直方图；每节点最多
    48 个输入、连线最多 2×节点数。读不出来时返回 limited=True，不冒充"树没变"。
    """
    if nt is None or depth > 3:
        return False
    if seen is None:
        seen = set()
    try:
        key = nt.as_pointer()
    except (AttributeError, RuntimeError):
        key = id(nt)
    if key in seen:
        return False
    seen.add(key)
    try:
        nodes = list(nt.nodes)
        links = list(nt.links)
    except (AttributeError, ReferenceError):
        return True  # 节点树读不出来：标记 limited，不冒充"树没变"
    limit = 80 if kind == "material" else 400
    try:
        name = str(getattr(nt, "name", ""))
    except (AttributeError, TypeError):
        name = ""
    if len(nodes) > limit:
        hist = {}
        for node in nodes:
            bid = str(getattr(node, "bl_idname", ""))
            hist[bid] = hist.get(bid, 0) + 1
        h.update(("NTL|%s|%s|%d|%s" % (
            kind, name, len(nodes), json.dumps(hist, sort_keys=True))).encode("utf-8"))
        return True
    limited = False
    h.update(("NT|%s|%d|%d" % (name, len(nodes), len(links))).encode("utf-8"))
    try:
        nodes = sorted(nodes, key=lambda n: getattr(n, "name", ""))
    except (AttributeError, TypeError):
        limited = True
    for node in nodes:
        h.update(("N|%s|%s|%s" % (getattr(node, "name", ""), getattr(node, "bl_idname", ""),
                                  getattr(node, "label", ""))).encode("utf-8"))
        try:
            inputs = list(getattr(node, "inputs", []) or [])
            if len(inputs) > 48:
                inputs = inputs[:48]
                limited = True
            for sock in inputs:
                val = _sock_value(sock)
                if val is not None:
                    h.update(("I|%s|%s" % (getattr(sock, "name", ""), val)).encode("utf-8"))
        except (AttributeError, TypeError, ReferenceError):
            limited = True
        # 一个节点组节点（Group）也可能嵌套；递归但限深。
        try:
            sub = getattr(node, "node_tree", None)
            if sub is not None and getattr(sub, "name", None) != getattr(nt, "name", None):
                if _hash_node_tree(sub, h, depth + 1, seen, kind):
                    limited = True
        except (AttributeError, TypeError, ReferenceError):
            limited = True
    try:
        max_links = max(1, 2 * len(nodes))
        if len(links) > max_links:
            links = links[:max_links]
            limited = True
        for link in links:
            h.update(("L|%s.%s>%s.%s" % (
                getattr(getattr(link, "from_node", None), "name", ""),
                getattr(getattr(link, "from_socket", None), "name", ""),
                getattr(getattr(link, "to_node", None), "name", ""),
                getattr(getattr(link, "to_socket", None), "name", ""))).encode("utf-8"))
    except (AttributeError, TypeError, ReferenceError):
        limited = True
    return limited


def _hash_modifiers(ob, h, seen=None):
    """修改器参数（不只是类型）：bevel 的 width/segments、boolean 的 solver、array 的 count…
    GN modifier 还要哈希 node_group 结构 + mod.properties.inputs（5.3 改 Offset 只动它）。
    """
    bits = []
    limited = False
    for mod in ob.modifiers:
        parts = [str(mod.type)]
        try:
            props = mod.bl_rna.properties
        except (AttributeError, ReferenceError):
            props, limited = [], True
        for prop in props:
            name = getattr(prop, "identifier", "")
            if name in ("rna_type", "name"):
                continue
            if getattr(prop, "type", "") not in ("FLOAT", "INT", "BOOLEAN", "ENUM", "STRING"):
                continue
            try:
                parts.append("%s=%s" % (name, round(float(getattr(mod, name)), 6)))
            except (TypeError, ValueError, AttributeError):
                try:
                    parts.append("%s=%s" % (name, getattr(mod, name)))
                except (AttributeError, ReferenceError):
                    continue
        bits.append("/".join(parts))
        try:
            if _hash_node_tree(getattr(mod, "node_group", None), h, 0, seen, "gn"):
                limited = True
        except (AttributeError, TypeError, ReferenceError):
            limited = True
        try:
            inputs = getattr(getattr(mod, "properties", None), "inputs", None)
            if inputs is not None:
                for key in sorted(inputs.keys()):
                    item = inputs[key]
                    try:
                        val = item.to_dict()
                    except (AttributeError, TypeError, ValueError):
                        val = str(item)[:200]
                    h.update(("GI|%s|%s" % (key, json.dumps(val, sort_keys=True, default=str))).encode("utf-8"))
        except (AttributeError, TypeError, ValueError):
            limited = True
    h.update(("D|" + "|".join(bits)).encode("utf-8"))
    return limited


def _hash_materials(mats, h, domains, seen=None, info=None):
    """材质参数（不能只哈希材质名）：Roughness/Metallic/Base Color 变了必须 changed=true。"""
    if not mats:
        return
    domains.append("materials")
    keys = ("Base Color", "Metallic", "Roughness", "IOR", "Alpha", "Emission Color",
            "Emission Strength", "Transmission Weight")
    for mat in mats:
        m = hashlib.sha256()
        try:
            m.update(("N|%s" % mat.name).encode("utf-8"))
            m.update(("C|" + ",".join("%.4f" % float(c) for c in mat.diffuse_color)).encode("utf-8"))
            m.update(("U|%s" % bool(getattr(mat, "use_nodes", False))).encode("utf-8"))
            nt = getattr(mat, "node_tree", None)
            if _hash_node_tree(nt, m, 0, seen, "material") and info is not None:
                info["truncated"] = True
            nodes = list(getattr(nt, "nodes", []) or [])
            m.update(("K|%d" % len(nodes)).encode("utf-8"))
            for node in nodes:
                if str(getattr(node, "type", "")) != "BSDF_PRINCIPLED":
                    continue
                for sock in getattr(node, "inputs", []):
                    if sock.name not in keys:
                        continue
                    val = getattr(sock, "default_value", None)
                    try:
                        val = tuple(round(float(x), 4) for x in val)
                    except TypeError:
                        try:
                            val = round(float(val), 4)
                        except (TypeError, ValueError):
                            pass
                    m.update(("I|%s=%s" % (sock.name, val)).encode("utf-8"))
        except Exception as e:
            domains.append("materials_unreadable")
            if info is not None:
                info["truncated"] = True
            _warn("digest.material", e)
        h.update(m.digest())


def _hash_drivers(ad, h, tag="DR"):
    """驱动器表达式/变量/目标；只改 expression 也必须 changed=true。"""
    if ad is None:
        return
    try:
        drivers = list(getattr(ad, "drivers", []) or [])
    except (AttributeError, TypeError, ReferenceError):
        return
    for drv in drivers:
        try:
            d = drv.driver
            h.update(("%s|%s|%d|%s|%s" % (
                tag, drv.data_path, drv.array_index, getattr(d, "type", ""),
                getattr(d, "expression", ""))).encode("utf-8"))
            for var in getattr(d, "variables", []) or []:
                h.update(("DV|%s|%s|%s" % (
                    getattr(var, "name", ""), getattr(var, "type", ""),
                    getattr(var, "is_simple_expression", ""))).encode("utf-8"))
                for tgt in getattr(var, "targets", []) or []:
                    h.update(("DT|%s|%s|%s|%s" % (
                        getattr(tgt, "id_type", ""),
                        getattr(getattr(tgt, "id", None), "name", ""),
                        getattr(tgt, "data_path", ""),
                        getattr(tgt, "transform_type", ""))).encode("utf-8"))
        except Exception as e:
            h.update(("DE|%s|%s" % (tag, str(e)[:120])).encode("utf-8"))


def _hash_shape_keys(ob, h):
    data = getattr(ob, "data", None)
    sk = getattr(data, "shape_keys", None)
    if sk is None:
        return
    try:
        blocks = list(getattr(sk, "key_blocks", []) or [])
    except (AttributeError, TypeError, ReferenceError):
        blocks = []
    h.update(("SK|%d" % len(blocks)).encode("utf-8"))
    for kb in blocks:
        try:
            h.update(("KB|%s|%.6f|%.6f|%.6f|%s|%s" % (
                kb.name, float(kb.value), float(getattr(kb, "slider_min", 0.0)),
                float(getattr(kb, "slider_max", 1.0)), bool(getattr(kb, "mute", False)),
                getattr(kb, "vertex_group", ""))).encode("utf-8"))
        except Exception as e:
            h.update(("KE|%s|%s" % (str(e)[:120])).encode("utf-8"))
    _hash_drivers(getattr(sk, "animation_data", None), h, "SKD")


def _hash_pose(ob, h):
    if getattr(ob, "type", None) != "ARMATURE":
        return
    pose = getattr(ob, "pose", None)
    if pose is None:
        return
    for pb in getattr(pose, "bones", []) or []:
        try:
            mb = [round(float(v), 6) for row in pb.matrix_basis for v in row]
            h.update(("PB|%s|%s" % (pb.name, ",".join(str(v) for v in mb))).encode("utf-8"))
            for con in getattr(pb, "constraints", []) or []:
                h.update(("PC|%s|%.5f" % (
                    getattr(con, "type", ""), float(getattr(con, "influence", 0.0)))).encode("utf-8"))
        except Exception as e:
            h.update(("PE|%s|%s" % (str(e)[:120])).encode("utf-8"))
    _hash_drivers(getattr(ob, "animation_data", None), h, "POD")


def _hash_object(ob, h, info, domains, budget, seen=None):
    """对象域：名字/类型/变换（含 matrix_basis，赋值后立刻可见）/材质槽/修改器参数。"""
    info["objects"] += 1
    h.update(("O|%s|%s|%s" % (ob.name, ob.type, getattr(getattr(ob, "data", None), "name", ""))).encode("utf-8"))
    reads = (
        ("M", lambda: ",".join(str(round(float(v), 6)) for row in ob.matrix_world for v in row)),
        # matrix_world is cached and can lag behind an assignment; matrix_basis is the
        # authoritative user transform (location/rotation/scale), so hash both.
        ("B", lambda: ",".join(str(round(float(v), 6)) for row in ob.matrix_basis for v in row)),
        ("P", lambda: str(getattr(getattr(ob, "parent", None), "name", ""))),
        ("L", lambda: ",".join(sorted(c.name for c in ob.users_collection))),
        ("A", lambda: ",".join(s.material.name if s.material else "" for s in ob.material_slots)),
    )
    for tag, read in reads:
        try:
            h.update((tag + "|" + read()).encode("utf-8"))
        except Exception as e:
            domains.append("object_partial")
            h.update(("%s|ERR|%s" % (tag, str(e)[:120])).encode("utf-8"))
    for tag, read in (
            ("modifiers", lambda: _hash_modifiers(ob, h, seen)),
            ("shape_keys", lambda: _hash_shape_keys(ob, h)),
            ("pose", lambda: _hash_pose(ob, h)),
            ("drivers", lambda: _hash_drivers(getattr(ob, "animation_data", None), h, "OB"))):
        try:
            if read():
                info["truncated"] = True
        except Exception as e:
            domains.append(tag + "_unreadable")
            h.update(("ERR|%s|%s" % (tag, str(e)[:120])).encode("utf-8"))
    return _hash_mesh(ob, h, info, domains, budget)


def _action_fcurves(act):
    """5.2+ layered action 的 fcurve 入口；旧版回退 Action.fcurves。

    结构判据是 act.layers，不要用 hasattr(act, "fcurves")：第三方 shim 可能只暴露第一个
    channelbag，会把其它 slot 静默漏掉。
    """
    layered = getattr(act, "layers", None) is not None
    if layered:
        slots = list(getattr(act, "slots", None) or [])
        curves = []
        seen = set()
        # 首选 bpy_extras；拿不到就退回 Action API（strip.channelbag），不再掉进
        # act.fcurves（layered action 上它不存在，旧写法会静默返回 []）。
        try:
            from bpy_extras import anim_utils
            for slot in slots:
                bag = anim_utils.action_get_channelbag_for_slot(act, slot)
                if bag is None:
                    continue
                for fc in getattr(bag, "fcurves", None) or []:
                    key = (fc.data_path, fc.array_index)
                    if key in seen:
                        continue
                    seen.add(key)
                    curves.append(fc)
            return curves
        except (ImportError, AttributeError, TypeError, RuntimeError) as e:
            _warn("digest.bpy_extras_fcurves", e)  # 退回 Action API，不静默当"没有动画"
        try:
            for layer in getattr(act, "layers", None) or []:
                for strip in getattr(layer, "strips", None) or []:
                    for slot in slots:
                        try:
                            bag = strip.channelbag(slot)
                        except (AttributeError, TypeError, RuntimeError):
                            bag = None
                        if bag is None:
                            continue
                        for fc in getattr(bag, "fcurves", None) or []:
                            key = (fc.data_path, fc.array_index)
                            if key in seen:
                                continue
                            seen.add(key)
                            curves.append(fc)
            return curves
        except Exception as exc:
            # 两条路都失败：交给调用方记进 domains，不要假装"没有动画"
            raise RuntimeError("layered action fcurves unreadable: %s" % exc)
    try:
        return list(act.fcurves)
    except (AttributeError, TypeError):
        return []


def _hash_actions(actions, h, domains):
    """动作域：action 名 + fcurve 路径/索引 + 关键帧值/插值/句柄 + 外推。"""
    if not actions:
        return
    domains.append("actions")
    for act in actions:
        try:
            fcs = _action_fcurves(act)
            h.update(("X|%s|%d" % (act.name, len(fcs))).encode("utf-8"))
            for fc in fcs:
                h.update(("Y|%s|%d|%s|%s" % (
                    fc.data_path, fc.array_index, getattr(fc, "extrapolation", ""),
                    bool(getattr(fc, "mute", False)))).encode("utf-8"))
                for kp in fc.keyframe_points:
                    co = kp.co
                    hl = kp.handle_left
                    hr = kp.handle_right
                    h.update(("K|%.5f|%.5f|%s|%.5f|%.5f|%.5f|%.5f|%s" % (
                        co.x, co.y, kp.interpolation,
                        hl.x, hl.y, hr.x, hr.y,
                        getattr(kp, "easing", ""))).encode("utf-8"))
                for mod in getattr(fc, "modifiers", []) or []:
                    h.update(("FM|%s|%s" % (getattr(mod, "type", ""), getattr(mod, "mute", ""))).encode("utf-8"))
        except Exception as e:
            # 动画域读失败必须可见：旧写法 pass，digest 假装稳定。
            domains.append("actions_unreadable")
            _warn("digest.action", e)


def _eval_stats(scene_objects):
    """depsgraph 评估后的 faces/verts + 有修改器的对象清单。

    零分配优先：ob_eval.data 直接给计数，只有不是 Mesh 才 to_mesh() 兜底并 finally 清理；
    对象/面/顶点有上限，触顶返回 limited=True，不冒充全量指纹。
    """
    import bpy
    faces = 0
    verts = 0
    mods = []
    limited = False
    limits = {"objects": 500, "faces": 2000000, "verts": 2000000}
    try:
        dg = bpy.context.evaluated_depsgraph_get()
    except Exception as e:
        _warn("digest.depsgraph", e)
        return 0, 0, mods, False
    counted = 0
    for ob in scene_objects:
        if getattr(ob, "type", None) != "MESH":
            continue
        if counted >= limits["objects"]:
            limited = True
            break
        # 隐藏且无修改器的对象不会贡献 eval 差异，跳过；有修改器的仍要算。
        if bool(getattr(ob, "hide_viewport", False)) and not getattr(ob, "modifiers", None):
            continue
        counted += 1
        try:
            ev = ob.evaluated_get(dg)
            data = getattr(ev, "data", None)
            if data is not None and hasattr(data, "polygons") and hasattr(data, "vertices"):
                f = len(data.polygons)
                v = len(data.vertices)
            else:
                me = ev.to_mesh()
                try:
                    f = len(me.polygons) if me is not None else 0
                    v = len(me.vertices) if me is not None else 0
                finally:
                    ev.to_mesh_clear()
            faces += f
            verts += v
        except Exception as e:
            _warn("digest.eval_object", e)
        try:
            names = [str(getattr(m, "type", "")) for m in getattr(ob, "modifiers", []) or []]
            if names:
                mods.append({"object": ob.name, "modifiers": names})
        except Exception as e:
            _warn("digest.eval_modifiers", e)
        if faces >= limits["faces"] or verts >= limits["verts"]:
            limited = True
            break
    return faces, verts, mods, limited


def _scene_digest():
    """场景**内容哈希**（不看 mtime）：对象/变换/材质/修改器 + 网格拓扑与（有上限的）顶点坐标。
    判据只用于"改没改"：超过顶点预算时 truncated=True，仍按拓扑与尺寸哈希。
    """
    import bpy

    t0 = time.time()
    h = hashlib.sha256()
    info = {"objects": 0, "meshes": 0, "verts": 0, "faces": 0, "truncated": False}
    domains = ["objects"]
    budget = DIGEST_MAX_FLOATS
    frame = None
    try:
        # filepath is deliberately NOT hashed: the same content saved under another
        # path is the same scene (field 反馈 4). It is reported separately as
        # filepath_changed by _digest_fields.
        h.update(("S|" + str(getattr(bpy.context.scene, "name", ""))).encode("utf-8"))
        # frame is NOT content: frame_set() is a read, and the same scene at 25 vs 1
        # must not report changed=true. Report it separately as frame/frame_after.
        frame = int(getattr(bpy.context.scene, "frame_current", 0) or 0)
    except (AttributeError, TypeError, ValueError, ReferenceError) as e:
        _warn("digest.scene_meta", e)
    # Scene content only: bpy.data.* also holds orphan/default datablocks (e.g. the
    # factory "Dots Stroke" material) that do not survive a save → digest of the same
    # scene changed after open_mainfile (found by the revert check).
    try:
        scene_objects = list(bpy.context.scene.objects)
    except (AttributeError, TypeError, ReferenceError) as e:
        _warn("digest.scene_objects", e)
        scene_objects = list(bpy.data.objects)
    seen = set()
    for ob in sorted(scene_objects, key=lambda o: o.name):
        budget = _hash_object(ob, h, info, domains, budget, seen)
    try:
        used = {}
        for ob in scene_objects:
            for slot in getattr(ob, "material_slots", []):
                if slot.material is not None:
                    used[slot.material.name] = slot.material
        mats = sorted(used.values(), key=lambda m: m.name)
    except Exception as e:
        domains.append("materials_unreadable")
        _warn("digest.material_slots", e)
        mats = []
    try:
        _hash_materials(mats, h, domains, seen, info)
    except Exception as e:
        domains.append("materials_unreadable")
        _warn("digest.materials", e)
    try:
        acts = sorted(bpy.data.actions, key=lambda a: a.name)
    except Exception as e:
        domains.append("actions_unreadable")
        _warn("digest.actions", e)
        acts = []
    _hash_actions(acts, h, domains)
    try:
        scene = bpy.context.scene
        _hash_node_tree(getattr(scene, "compositing_node_group", None) or getattr(scene, "node_tree", None), h, 0, seen, "material")
    except Exception as e:
        domains.append("compositor_unreadable")
        _warn("digest.compositor", e)
    try:
        ev_faces, ev_verts, mods, eval_limited = _eval_stats(scene_objects)
    except Exception as e:
        domains.append("eval_unreadable")
        _warn("digest.eval_stats", e)
        ev_faces, ev_verts, mods, eval_limited = 0, 0, [], False
    elapsed = int((time.time() - t0) * 1000)
    return {
        "algo": DIGEST_ALGO, "digest": h.hexdigest()[:12], "scope": "scene", "domains": domains,
        "file": (getattr(bpy.data, "filepath", None) or None), "materials": len(mats),
        "objects": info["objects"], "meshes": info["meshes"], "verts": info["verts"], "faces": info["faces"],
        "eval_faces": ev_faces, "eval_verts": ev_verts, "modifiers": mods[:200], "frame": frame,
        "truncated": info["truncated"], "limited": bool(info["truncated"] or eval_limited),
        "ms": elapsed, "digest_ms": elapsed,
    }


def _digest_fields(before, after, elapsed_ms, kit_source):
    """exec digest=true 的结构化字段（纯函数，单测不依赖 bpy）。

    auto_restore / restore_applied 恒 False：本插件**从不**自动回滚 —— 改了就是改了。
    """
    b0 = before or {}
    a0 = after or {}
    b = b0.get("digest")
    a = a0.get("digest")
    fb = int(b0.get("faces") or 0)
    fa = int(a0.get("faces") or 0)
    efb = int(b0.get("eval_faces") or 0)
    efa = int(a0.get("eval_faces") or 0)
    evb = int(b0.get("eval_verts") or 0)
    eva = int(a0.get("eval_verts") or 0)
    file_before = b0.get("file")
    file_after = a0.get("file")
    return {
        "digest_before": b, "digest_after": a,
        "changed": bool(b is not None and a is not None and b != a),
        "faces_before": fb, "faces_after": fa, "faces_delta": fa - fb,
        "eval_faces_before": efb, "eval_faces_after": efa, "eval_faces_delta": efa - efb,
        "eval_verts_before": evb, "eval_verts_after": eva,
        "frame_before": b0.get("frame"), "frame_after": a0.get("frame"),
        "modifiers_after": a0.get("modifiers") or [],
        "verts_delta": int(a0.get("verts") or 0) - int(b0.get("verts") or 0),
        "objects_delta": int(a0.get("objects") or 0) - int(b0.get("objects") or 0),
        "filepath_before": file_before, "filepath_after": file_after,
        "filepath_changed": file_before != file_after,
        "digest_scope": list(a0.get("domains") or b0.get("domains") or ["objects"]),
        "digest_algo": a0.get("algo") or b0.get("algo") or DIGEST_ALGO,
        "restore_applied": False, "auto_restore": False,
        "kit_source": kit_source, "elapsed_ms": int(elapsed_ms),
        "digest_truncated": bool(a0.get("truncated") or b0.get("truncated")),
        "digest_limited": bool(a0.get("limited") or b0.get("limited") or a0.get("truncated") or b0.get("truncated")),
        "digest_ms": int(a0.get("digest_ms") or a0.get("ms") or elapsed_ms),
    }


def _digest():
    d = _scene_digest()
    return {
        "ok": True, "scope": d["scope"], "digest": d["digest"],
        "digest_scope": list(d.get("domains") or ["objects"]), "digest_algo": d["algo"],
        "file": d["file"], "objects": d["objects"], "meshes": d["meshes"],
        "verts": d["verts"], "faces": d["faces"],
        "eval_faces": d.get("eval_faces"), "eval_verts": d.get("eval_verts"),
        "modifiers": d.get("modifiers") or [], "frame": d.get("frame"),
        "materials": d["materials"], "truncated": d["truncated"],
        "limited": bool(d.get("limited") or d.get("truncated")),
        "digest_ms": d.get("digest_ms") or d["ms"],
        "kit_source": _kit_source(), "auto_restore": False, "restore_applied": False,
        "elapsed_ms": d["ms"],
    }


def _exec(code, timeout_ms=None, with_digest=False):
    global _calls, _errors
    _calls += 1
    K = _kernel_bootstrap()
    _load_action_helper(K)
    t0 = time.time()
    d0 = _scene_digest() if with_digest else None
    out, err = io.StringIO(), io.StringIO()
    ok, tb, errmsg = True, None, None
    ns = {"K": K, "bpy": K.bpy, "math": K.math, "mathutils": K.mathutils, "Vector": K.mathutils.Vector}
    try:
        import contextlib
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exec(compile(code, "<dsh_worker>", "exec"), ns)
    except Exception as e:
        ok = False; errmsg = "%s: %s" % (type(e).__name__, e); tb = traceback.format_exc()
        _errors += 1
    stdout = out.getvalue()
    result = None
    lines = [l for l in stdout.splitlines() if l.startswith("HEADLESS ")]
    if lines:
        try:
            result = json.loads(lines[-1][len("HEADLESS "):].strip())
        except Exception as e:
            result = {"_parse_error": str(e), "raw": lines[-1][:300]}
    try:
        _bpy = ns.get("bpy") or __import__("bpy")
        _file = getattr(_bpy.data, "filepath", None) or None
        _objects = len(_bpy.data.objects)
    except (AttributeError, ImportError, TypeError, RuntimeError) as e:
        _warn("exec.file_state", e)
        _file, _objects = None, None
    payload = {"ok": ok, "ms": int((time.time() - t0) * 1000), "stdout": stdout[-8000:], "stderr": err.getvalue()[-4000:],
               "result": result, "error": errmsg, "traceback": tb,
               "file": _file, "objects": _objects}
    if with_digest:
        elapsed = int((time.time() - t0) * 1000)
        payload.update(_digest_fields(d0, _scene_digest(), elapsed, _kit_source()))
    return payload


def _status(gpu_info):
    import bpy
    K = kernel_or_none()
    return {"ok": True, "version": WORKER_VERSION, "pid": os.getpid(), "gpu": gpu_info,
            "uptime_s": int(time.time() - _started), "calls": _calls, "errors": _errors,
            "objects": len(bpy.data.objects), "file": bpy.data.filepath or None,
            "kernel_modules": sorted([a for a in dir(K) if K and a.startswith("dsh_") and a.endswith("_api")]),
            "boot": _boot_info, "frame_dir": _frame_dir()}


def main():
    port = int(_arg("--port", "9879"))
    gpu_mode = _arg("--gpu", "auto")
    engine = str(_arg("--engine", "eevee")).lower()
    host = _arg("--host", "127.0.0.1")
    gpu_info = _engine_setup(gpu_mode, engine)
    boot_info = _run_boot(_arg("--boot", None))
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((host, port))
    srv.listen(4)
    _bpy = __import__("bpy")
    print("DSH_WORKER " + _j({"ready": True, "port": port, "pid": os.getpid(), "version": WORKER_VERSION,
                              "gpu": gpu_info, "boot": boot_info,
                              "file": getattr(_bpy.data, "filepath", None) or None,
                              "objects": len(_bpy.data.objects),
                              "blender": _bpy.app.version_string}), flush=True)
    stop = False
    while not stop:
        try:
            conn, addr = srv.accept()          # 主线程阻塞等待 —— bpy 调用随后也在主线程执行
        except Exception as e:
            print("DSH_WORKER_ERR " + _j({"accept": str(e)}), flush=True)
            time.sleep(0.2)
            continue
        conn.settimeout(None)
        f = conn.makefile("rwb")
        try:
            for raw in f:
                try:
                    req = json.loads(raw.decode("utf-8", "replace").strip() or "{}")
                except Exception as e:
                    f.write((_j({"id": None, "ok": False, "error": "bad json: %s" % e}) + "\n").encode()); f.flush(); continue
                rid = req.get("id")
                op = str(req.get("op") or "ping")
                if op == "ping":
                    resp = {"id": rid, "ok": True, "pong": True, "uptime_s": int(time.time() - _started)}
                elif op == "status":
                    resp = {"id": rid, "status": _status(gpu_info)}
                elif op == "digest":
                    resp = {"id": rid}
                    resp.update(_digest())
                elif op == "exec":
                    _purged = _purge_modules(req.get("purgePrefixes") or [])
                    r = _exec(
                        str(req.get("code") or ""),
                        req.get("timeoutMs"),
                        bool(req.get("digest")),
                    )
                    if _purged:
                        r["purged"] = _purged
                    resp = {"id": rid}; resp.update(r)
                elif op == "see":
                    resp = {"id": rid}; resp.update(_see(req.get("spec") or req.get("see") or {}))
                elif op == "watch":
                    resp = {"id": rid}; resp.update(_watch(req.get("spec") or req.get("watch") or {}))
                elif op == "reset":
                    r = _reset()
                    resp = {"id": rid}; resp.update(r)
                elif op == "checkpoint":
                    resp = {"id": rid}; resp.update(_checkpoint(req.get("spec") or req.get("checkpoint") or {}))
                elif op == "revert":
                    resp = {"id": rid}; resp.update(_revert(req.get("spec") or req.get("revert") or {}))
                elif op == "relocate":
                    resp = {"id": rid}; resp.update(_relocate(req.get("spec") or req.get("relocate") or {}))
                elif op == "checkpoints":
                    resp = {"id": rid}; resp.update(_checkpoints(req.get("spec") or {}))
                elif op == "shutdown":
                    resp = {"id": rid, "ok": True, "bye": True}
                    f.write((_j(resp) + "\n").encode()); f.flush()
                    stop = True
                    break
                else:
                    resp = {"id": rid, "ok": False, "error": "unknown op: %s" % op}
                f.write((_j(resp) + "\n").encode()); f.flush()
        except Exception as e:
            try:
                f.write((_j({"ok": False, "error": "conn error: %s" % e}) + "\n").encode()); f.flush()
            except (OSError, ValueError):
                pass  # 对端已断开：错误回执写不出去，连接即将关闭
        finally:
            try:
                f.close(); conn.close()
            except (OSError, ValueError):
                pass  # 关闭失败无需处理（进程退出时由 OS 回收）
    try:
        srv.close()
    except OSError:
        pass  # 监听 socket 关闭失败不影响退出
    print("DSH_WORKER_STOP " + _j({"calls": _calls, "errors": _errors, "uptime_s": int(time.time() - _started)}), flush=True)


if __name__ == "__main__":
    main()