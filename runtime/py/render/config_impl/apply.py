# -*- coding: utf-8 -*-
"""声明式 render 的唯一参数读取/落地函数（issue #19，抽取阶段）。

旧实现把 engine / resolution / samples / device / format / output / camera 逐行拼成
Blender 的 `--python-expr`。本阶段只换传递方式：一个结构化 JSON 进来，落地顺序与旧前导
逐段对应（resolution → engine → device/samples（此处打印 DSH_RENDER）→ format → output →
camera），任何一段抛异常都会中止后续段落 —— 与旧实现完全一致，不新增失败路径。

加载方式：队列渲染前导按 __file__ 定位本文件并 exec（与 channels_impl/metrics.py 同一套），
所以不登记 runtime/py/modules.json（顶层模块清单只放公开 K.dsh_*_api 入口）。
"""
import json

# Blender 4.2 LTS 用 BLENDER_EEVEE_NEXT，5.0 起改回 BLENDER_EEVEE（release notes 5.0）。
EEVEE_ALIASES = {
    "BLENDER_EEVEE_NEXT": "BLENDER_EEVEE",
    "BLENDER_EEVEE": "BLENDER_EEVEE_NEXT",
}


def _warn(applied, code, message):
    applied["warnings"].append(code + ": " + str(message)[:160])


def _bind_cycles_device(applied, config, scene, prefs):
    """Cycles 分支：按请求绑定后端/设备，并把实际状态写进 applied（旧 renderDevicePrelude 语义）。"""
    requested_device = config.get("device") or "auto"
    requested_type = config.get("compute_device_type") or ""
    want_cpu = requested_device == "cpu" or requested_type in ("NONE", "CPU")
    want_gpu = requested_device == "gpu" or (
        requested_device == "auto" and requested_type not in ("NONE", "CPU")
    )
    if requested_device == "cpu" and requested_type not in ("", "NONE", "CPU"):
        _warn(
            applied,
            "device_conflict",
            "device=cpu overrides compute_device_type=" + requested_type,
        )
    if want_cpu:
        scene.cycles.device = "CPU"
    else:
        types = [requested_type] if requested_type else ["OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"]
        errs = []
        chosen = None
        for device_type in types:
            try:
                prefs.compute_device_type = device_type
                prefs.get_devices()
                gpus = [item for item in prefs.devices if item.type == device_type]
                if gpus:
                    for item in prefs.devices:
                        item.use = item.type == device_type
                    chosen = device_type
                    break
            except Exception as error:
                errs.append("%s: %s" % (device_type, error))
        applied["tried"] = errs
        if chosen:
            scene.cycles.device = "GPU"
        else:
            try:
                prefs.compute_device_type = "NONE"
            except Exception:
                pass
            scene.cycles.device = "CPU"
            applied["fell_back_to_cpu"] = True
            _warn(
                applied,
                "gpu_unavailable",
                "no GPU backend available (tried " + "/".join(types) + ")",
            )
    try:
        applied["compute_device_type"] = str(prefs.compute_device_type)
    except Exception:
        pass
    try:
        applied["devices_used"] = sorted(
            {str(item.name) for item in prefs.devices if item.use and item.type != "CPU"}
        )
    except Exception:
        pass
    applied["scene_device"] = str(getattr(scene.cycles, "device", "") or "")
    if want_gpu and applied["scene_device"] != "GPU":
        applied["fell_back_to_cpu"] = True
        if not any(w.startswith("gpu_unavailable") for w in applied["warnings"]):
            _warn(applied, "gpu_not_bound", "scene.cycles.device=" + applied["scene_device"])


def _apply_samples(applied, config, scene):
    samples = config.get("samples")
    if samples is not None:
        count = int(samples)
        engine = str(scene.render.engine)
        if engine == "CYCLES":
            scene.cycles.samples = count
        elif engine.startswith("BLENDER_EEVEE"):
            if hasattr(scene.eevee, "taa_render_samples"):
                scene.eevee.taa_render_samples = count
        else:
            _warn(applied, "samples_not_applicable", "engine=" + engine)
    engine = str(scene.render.engine)
    if engine == "CYCLES":
        applied["samples"] = int(getattr(scene.cycles, "samples", 0) or 0)
    elif engine.startswith("BLENDER_EEVEE"):
        applied["samples"] = int(getattr(scene.eevee, "taa_render_samples", 0) or 0)


def _apply_device_and_samples(applied, config, scene, prefs, prefs_error=None):
    """旧 renderDevicePrelude 的逐行语义：设备枚举 + 采样（回执在调用方打印）。"""
    if str(scene.render.engine) == "CYCLES":
        if prefs is None:
            _warn(
                applied,
                "cycles_prefs_unavailable",
                prefs_error if prefs_error is not None else "cycles addon preferences are not available",
            )
        else:
            _bind_cycles_device(applied, config, scene, prefs)
    else:
        applied["device_applicable"] = False
        if config.get("device") == "gpu" or config.get("compute_device_type"):
            _warn(applied, "device_ignored", "engine=" + str(scene.render.engine) + " is not CYCLES")
    _apply_samples(applied, config, scene)


def _apply_outputs(config, scene, data):
    """旧 renderPrelude 的尾段：format → output → camera（顺序保持）。"""
    render = scene.render
    fmt = config.get("format")
    if fmt:
        render.image_settings.file_format = fmt
    output = config.get("output")
    if output:
        render.filepath = output
    camera = config.get("camera")
    if camera is not None:
        if camera is True:
            return
        scene.camera = data.objects.get(camera) if data is not None else None


def apply_render_config(config, scene, data=None, version_string="", version=None, prefs=None, prefs_error=None):
    """把结构化 render 配置落到 bpy，并打印一条 DSH_RENDER 回执。

    config / scene / data / version / prefs 全部由调用方注入；scene 是 bpy.context.scene，
    data 是 bpy.data，prefs 是 cycles addon 的 preferences（取不到时传 None）。
    """
    render = scene.render
    applied = {
        "engine": None,
        "engine_requested": bool(config.get("engine_requested")),
        "engine_requested_value": config.get("engine"),
        "engine_alias": None,
        "engine_before": str(render.engine),
        "samples_requested": config.get("samples"),
        "samples": None,
        "device_requested": config.get("device") or "auto",
        "compute_device_type_requested": config.get("compute_device_type") or "auto",
        "compute_device_type": None,
        "devices_used": [],
        "scene_device": None,
        "fell_back_to_cpu": False,
        "warnings": [],
    }
    resolution = config.get("resolution")
    if resolution is not None:
        render.resolution_x = resolution[0]
        render.resolution_y = resolution[1]
        render.resolution_percentage = 100

    requested = config.get("engine")
    if requested:
        try:
            render.engine = requested
        except TypeError:
            alias = EEVEE_ALIASES.get(requested)
            if alias is None:
                raise
            render.engine = alias
            applied["engine_alias"] = alias

    _apply_device_and_samples(applied, config, scene, prefs, prefs_error)

    engine = str(render.engine)
    applied["engine"] = engine
    applied["engine_source"] = "requested" if applied["engine_requested"] else "inherit"
    if applied["engine_alias"]:
        _warn(
            applied,
            "engine_alias",
            "%s → %s (Blender %s)"
            % (applied["engine_requested_value"], engine, version_string or "?"),
        )
    print("DSH_RENDER " + json.dumps(applied, ensure_ascii=False), flush=True)

    _apply_outputs(config, scene, data)