# -*- coding: utf-8 -*-
"""声明式 render 的唯一参数读取/校验/落地函数（issue #19，失败显性化阶段）。

旧实现把 engine / resolution / samples / device / format / output / camera 逐行拼成
Blender 的 `--python-expr`：任何一行抛异常，后续设置静默跳过，作业仍 completed/exit=0。
现在只注入一个结构化 JSON，落地统一走 apply_render_config：

  - 每个字段独立应用，失败收集进 failures（field + message），不中断其它字段；
  - 任一字段失败 → ok=False + code=render_config_apply_failed + 首个失败字段；
  - 结构非法先校验，不做"带半套参数出图"；
  - 设备回退仍是 degraded（warning + fell_back_to_cpu），不是失败；
  - 不 import bpy：scene / data / prefs / version 由调用方注入，纯逻辑可直接单测。

加载方式：队列渲染前导按 __file__ 定位本文件并 exec（与 channels_impl/metrics.py 同一套），
所以不登记 runtime/py/modules.json（顶层模块清单只放公开 K.dsh_*_api 入口）。
"""
CONFIG_VERSION = 1
# NONE 是合法值：不指定计算设备，等价于回退 CPU（与 TS 白名单 / presenter 文案同口径）。
COMPUTE_DEVICE_TYPES = ("AUTO", "OPTIX", "CUDA", "HIP", "ONEAPI", "METAL", "NONE")
DEVICE_VALUES = ("auto", "gpu", "cpu")
RESOLUTION_MAX = 65536
SAMPLES_MAX = 1000000
EEVEE_ALIASES = {
    "BLENDER_EEVEE_NEXT": "BLENDER_EEVEE",
    "BLENDER_EEVEE": "BLENDER_EEVEE_NEXT",
}


def _is_int(value):
    # bool 是 int 的子类：True/False 不能当采样数/分辨率。
    return type(value) is int


def _bad(field, message):
    return {"field": field, "message": "%s: %s" % (field, message)}


def _warn(applied, code, message):
    applied["warnings"].append(code + ": " + str(message)[:160])


def _engine_name_for(version):
    """按 Blender 版本给出该区段真实的 EEVEE 标识（4.2–4.9 是 NEXT）。"""
    if version is None:
        return "BLENDER_EEVEE"
    try:
        version = tuple(version)
    except TypeError:
        return "BLENDER_EEVEE"
    return "BLENDER_EEVEE_NEXT" if (4, 2, 0) <= version < (5, 0, 0) else "BLENDER_EEVEE"


def _engine_enum(render):
    try:
        prop = render.bl_rna.properties["engine"]
        return [str(item.identifier) for item in prop.enum_items]
    except Exception:
        return []


def validate_config(config):
    """结构校验（不碰 bpy）：返回 [{field,message}]，空列表 = 合法。"""
    if not isinstance(config, dict):
        return [_bad("config", "必须是一个 JSON 对象（收到 %s）" % type(config).__name__)]
    problems = []
    if config.get("version") != CONFIG_VERSION:
        problems.append(_bad("version", "只认 version=%d（收到 %r）" % (CONFIG_VERSION, config.get("version"))))
    engine = config.get("engine")
    if engine is not None and (not isinstance(engine, str) or not engine.strip()):
        problems.append(_bad("engine", "只认非空引擎标识或 null（收到 %r）" % (engine,)))
    resolution = config.get("resolution")
    if resolution is not None:
        ok = (
            isinstance(resolution, (list, tuple))
            and len(resolution) == 2
            and all(_is_int(v) and 1 <= v <= RESOLUTION_MAX for v in resolution)
        )
        if not ok:
            problems.append(_bad("resolution", "只认 [width,height] 两个 1..%d 的整数" % RESOLUTION_MAX))
    samples = config.get("samples")
    if samples is not None and (not _is_int(samples) or not 1 <= samples <= SAMPLES_MAX):
        problems.append(_bad("samples", "只认 1..%d 的整数或 null（收到 %r）" % (SAMPLES_MAX, samples)))
    if config.get("device") not in DEVICE_VALUES:
        problems.append(_bad("device", "只认 %s（收到 %r）" % (" | ".join(DEVICE_VALUES), config.get("device"))))
    if config.get("compute_device_type") not in ("",) + COMPUTE_DEVICE_TYPES:
        problems.append(_bad("compute_device_type", "只认 %s 或空串" % (" | ".join(COMPUTE_DEVICE_TYPES),)))
    fmt = config.get("format")
    if fmt is not None and (not isinstance(fmt, str) or not fmt.strip()):
        problems.append(_bad("format", "只认非空图片格式或 null（收到 %r）" % (fmt,)))
    output = config.get("output")
    if output is not None and not isinstance(output, str):
        problems.append(_bad("output", "只认字符串或 null（收到 %r）" % (output,)))
    frames = config.get("frames")
    if frames is not None:
        ok = (
            isinstance(frames, (list, tuple))
            and len(frames) == 2
            and all(_is_int(v) for v in frames)
        )
        if not ok:
            problems.append(_bad("frames", "只认 [start,end] 两个整数或 null（收到 %r）" % (frames,)))
    camera = config.get("camera")
    if not (camera is None or camera is True or (isinstance(camera, str) and camera.strip())):
        problems.append(_bad("camera", "只认 true / 相机对象名 / null（收到 %r）" % (camera,)))
    return problems


def _apply_engine(applied, failures, config, render, version, version_string):
    requested = config.get("engine")
    if not requested:
        applied["engine"] = str(render.engine)
        applied["engine_source"] = "inherit"
        return
    applied["engine_requested"] = True
    applied["engine_requested_value"] = requested
    applied["engine_source"] = "requested"
    try:
        render.engine = requested
        applied["engine"] = str(render.engine)
        return
    except Exception as first:
        alias = EEVEE_ALIASES.get(requested)
        if alias is not None:
            try:
                render.engine = alias
                applied["engine"] = str(render.engine)
                applied["engine_alias"] = alias
                return
            except Exception as second:
                failures.append(_bad("engine", _engine_message(requested, alias, second, version, version_string, render)))
                return
        failures.append(_bad("engine", _engine_message(requested, None, first, version, version_string, render)))


def _engine_message(requested, alias, error, version, version_string, render):
    parts = [
        "%s 不被 Blender %s 接受（%s: %s）"
        % (requested, version_string or "?", type(error).__name__, str(error)[:160])
    ]
    if alias is not None:
        parts.append("别名 %s 也不可用" % alias)
    parts.append("该版本 EEVEE 标识是 %s" % _engine_name_for(version))
    enum = _engine_enum(render)
    if enum:
        parts.append("可用枚举：%s" % ", ".join(enum))
    return "；".join(parts)


def _apply_resolution(applied, failures, config, render):
    resolution = config.get("resolution")
    if resolution is None:
        return
    try:
        render.resolution_x = resolution[0]
        render.resolution_y = resolution[1]
        render.resolution_percentage = 100
        applied["resolution"] = [resolution[0], resolution[1]]
    except Exception as error:
        failures.append(_bad("resolution", "%s: %s" % (type(error).__name__, str(error)[:160])))


def _apply_format(applied, failures, config, render):
    fmt = config.get("format")
    if fmt is None:
        return
    try:
        render.image_settings.file_format = fmt
        applied["format"] = fmt
    except Exception as error:
        failures.append(_bad("format", "%s: %s" % (type(error).__name__, str(error)[:160])))


def _output_frame(config, scene):
    """回执里的实际落盘文件用第一帧算（单帧作业就是它；多帧作业随后续帧号命名）。"""
    frames = config.get("frames")
    if frames:
        return int(frames[0])
    return int(getattr(scene, "frame_current", 1) or 1)


def _apply_output(applied, failures, config, render, scene):
    """落地 output，并让回执说出**实际落盘文件**（issue #90）。

    显式媒体文件名（final_cycles.png）是文件；目录 / 帧模板由 Blender 展开帧号。
    这里不自己拼文件名：直接问 render.frame_path()，帧号位置与扩展名都以 bpy 为准。
    """
    output = config.get("output")
    if output is None:
        return
    try:
        render.filepath = output
        applied["output"] = output
    except Exception as error:
        failures.append(_bad("output", "%s: %s" % (type(error).__name__, str(error)[:160])))
        return
    frame = _output_frame(config, scene)
    applied["output_frame"] = frame
    try:
        applied["output_file"] = str(render.frame_path(frame=frame))
    except Exception as error:
        # 只是回执少一个文件名，不回滚已落地的 output（作业仍按配置渲染）。
        _warn(applied, "output_file_unknown", "%s: %s" % (type(error).__name__, str(error)[:120]))


def _apply_camera(applied, failures, config, scene, data):
    camera = config.get("camera")
    if camera is None:
        return
    if camera is True:
        if scene.camera is None:
            failures.append(_bad("camera", "camera=true 但场景没有相机（不会静默改用无相机渲染）"))
            return
        applied["camera"] = getattr(scene.camera, "name", None)
        return
    try:
        target = data.objects.get(camera) if data is not None else None
    except Exception as error:
        failures.append(_bad("camera", "%s: %s" % (type(error).__name__, str(error)[:160])))
        return
    if target is None:
        failures.append(_bad("camera", "找不到相机对象 %r" % (camera,)))
        return
    try:
        scene.camera = target
        applied["camera"] = camera
    except Exception as error:
        failures.append(_bad("camera", "%s: %s" % (type(error).__name__, str(error)[:160])))


def _apply_samples(applied, failures, config, scene):
    samples = config.get("samples")
    applied["samples_requested"] = samples
    engine = str(scene.render.engine)
    if samples is not None:
        try:
            if engine == "CYCLES":
                scene.cycles.samples = int(samples)
            elif engine.startswith("BLENDER_EEVEE"):
                eevee = getattr(scene, "eevee", None)
                if eevee is None or not hasattr(eevee, "taa_render_samples"):
                    failures.append(_bad("samples", "引擎 %s 没有 taa_render_samples" % engine))
                    return
                eevee.taa_render_samples = int(samples)
            else:
                failures.append(_bad("samples", "引擎 %s 不支持采样数（显式请求即失败）" % engine))
                return
        except Exception as error:
            failures.append(_bad("samples", "%s: %s" % (type(error).__name__, str(error)[:160])))
            return
    engine = str(scene.render.engine)
    if engine == "CYCLES":
        applied["samples"] = int(getattr(scene.cycles, "samples", 0) or 0)
    elif engine.startswith("BLENDER_EEVEE"):
        applied["samples"] = int(getattr(scene.eevee, "taa_render_samples", 0) or 0)


def _bind_cycles_device(applied, config, scene, prefs):
    """Cycles 分支：绑不上 GPU 是 degraded（warning + fell_back_to_cpu），不是失败。"""
    requested_device = config.get("device") or "auto"
    requested_type = config.get("compute_device_type") or ""
    want_cpu = requested_device == "cpu" or requested_type in ("NONE", "CPU")
    want_gpu = requested_device == "gpu" or (
        requested_device == "auto" and requested_type not in ("NONE", "CPU")
    )
    if requested_device == "cpu" and requested_type not in ("", "NONE", "CPU"):
        _warn(applied, "device_conflict", "device=cpu overrides compute_device_type=" + requested_type)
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
                if [item for item in prefs.devices if item.type == device_type]:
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
            _warn(applied, "gpu_unavailable", "no GPU backend available (tried " + "/".join(types) + ")")
    # NONE 是合法值：回执里如实写 Blender 实际状态。
    applied["compute_device_type"] = str(getattr(prefs, "compute_device_type", "") or "")
    applied["devices_used"] = sorted(
        {str(item.name) for item in prefs.devices if item.use and item.type != "CPU"}
    )
    applied["scene_device"] = str(getattr(scene.cycles, "device", "") or "")
    if want_gpu and applied["scene_device"] != "GPU":
        applied["fell_back_to_cpu"] = True
        if not any(w.startswith("gpu_unavailable") for w in applied["warnings"]):
            _warn(applied, "gpu_not_bound", "scene.cycles.device=" + applied["scene_device"])


def _apply_device(applied, config, scene, prefs, prefs_error):
    requested_device = config.get("device") or "auto"
    requested_type = config.get("compute_device_type") or ""
    applied["device_requested"] = requested_device
    applied["compute_device_type_requested"] = requested_type or "auto"
    render = scene.render
    if str(render.engine) != "CYCLES":
        applied["device_applicable"] = False
        if requested_device == "gpu" or requested_type:
            _warn(applied, "device_ignored", "engine=" + str(render.engine) + " is not CYCLES")
        return
    if prefs is None:
        _warn(
            applied,
            "cycles_prefs_unavailable",
            prefs_error if prefs_error is not None else "cycles addon preferences are not available",
        )
        if requested_device == "cpu" or requested_type in ("NONE", "CPU"):
            scene.cycles.device = "CPU"
        else:
            applied["fell_back_to_cpu"] = True
        return
    _bind_cycles_device(applied, config, scene, prefs)


def _receipt(applied, failures):
    first = failures[0]["field"] if failures else None
    applied["ok"] = not failures
    applied["field"] = first
    applied["failures"] = failures
    return {
        "ok": not failures,
        "code": "render_config_apply_failed" if failures else None,
        "field": first,
        "failures": failures,
        "applied": applied,
    }


def apply_render_config(config, scene, data=None, version_string="", version=None, prefs=None, prefs_error=None):
    """落地一个结构化 render 配置，永远返回结构化回执（不向字段级异常抛出）。

    config / scene / data / version / prefs 全部由调用方注入；scene 是 bpy.context.scene，
    data 是 bpy.data，prefs 是 cycles addon 的 preferences（取不到时传 None）。
    """
    applied = {
        "engine": None,
        "engine_requested": False,
        "engine_requested_value": None,
        "engine_alias": None,
        "engine_before": None,
        "engine_source": "inherit",
        "samples_requested": None,
        "samples": None,
        "device_requested": "auto",
        "compute_device_type_requested": "auto",
        "compute_device_type": None,
        "devices_used": [],
        "scene_device": None,
        "fell_back_to_cpu": False,
        "resolution": None,
        "format": None,
        "output": None,
        "output_file": None,
        "output_frame": None,
        "camera": None,
        "warnings": [],
    }
    failures = validate_config(config)
    if failures:
        # 结构非法：一条参数都不落地，避免带着半套参数出图。
        return _receipt(applied, failures)
    render = scene.render
    applied["engine_before"] = str(render.engine)
    _apply_resolution(applied, failures, config, render)
    _apply_engine(applied, failures, config, render, version, version_string)
    _apply_samples(applied, failures, config, scene)
    _apply_device(applied, config, scene, prefs, prefs_error)
    _apply_format(applied, failures, config, render)
    _apply_output(applied, failures, config, render, scene)
    _apply_camera(applied, failures, config, scene, data)
    if applied["engine_alias"]:
        _warn(
            applied,
            "engine_alias",
            "%s → %s (Blender %s)"
            % (applied["engine_requested_value"], applied["engine"], version_string or "?"),
        )
    return _receipt(applied, failures)
