# -*- coding: utf-8 -*-
"""render pass 真机采集（depth / normal / object_index）：渲染前武装，渲染后落盘成契约产物。

台账（issue #15 / #117 第 1 项）：
  · 渲染前（PASSES_PLAN 尾段）：按请求启用 view_layer.use_pass_z / use_pass_normal /
    use_pass_object_index，为当前渲染层候选对象分配确定性 pass_index（按对象名排序、从 1 起），
    建 Compositor Render Layers → File Output 节点把原始 pass 写成 OpenEXR（4.x 用
    base_path/file_slots，5.x 用 directory/file_name/file_output_items）；
  · 渲染后（PASSES 尾段）：按帧读回原始 EXR，翻成从上到下的 numpy 数组，depth=float32 2D、
    normal=float32 (h,w,3)、object_index=uint32 2D；通过 manifest.save_pass 落 .npy + sidecar，
    只用本次捕获结果生成 passes-manifest.json 与 PASSES 回执（**不含像素数组**）；
  · object_index_map 是渲染候选名册，不表示对象实际占据像素；完全遮挡/出画对象仍可能在表内；
  · 诚实三态：缺标志 / 缺 socket / 渲染未产出原始文件 / 缺对象映射 → 不写 manifest，
    该通道报 skipped/error，JS 侧判 degraded。历史产物不能代替本次捕获。

位置：passes_impl 子包，不登记 modules.json。顶层只 import numpy/标准库（无 bpy）：
队列渲染作业按 __file__ 定位 exec，纯函数可直接单测。
"""
import json
import os
import re
import sys
import tempfile
import types

import numpy as np

RAW_DIR = "raw"
CAPTURE_FILE = "capture.json"
SUMMARY_FILE = "passes-manifest.json"
MAX_PASS_INDEX = 32767
# Fixed no-hit marker from Cycles/Workbench, not a scene-space distance.
DEPTH_NO_HIT = np.float32(1e10)

# pass 名 → ViewLayer 开关属性（与 Blender RNA 同名）。
PASS_ATTRS = {
    "depth": "use_pass_z",
    "normal": "use_pass_normal",
    "object_index": "use_pass_object_index",
}
# Render Layers 节点输出 socket 候选名：4.x / 5.x 改名（Z→Depth、IndexOB→Object Index）。
PASS_SOCKETS = {
    "depth": ("Depth", "Z"),
    "normal": ("Normal",),
    "object_index": ("Object Index", "IndexOB"),
}
# 不参与 Object Index 像素的非几何对象（相机/灯光/空物体等没有可索引表面）。
NON_RENDERABLE_TYPES = frozenset(("CAMERA", "LIGHT", "EMPTY", "SPEAKER", "LIGHT_PROBE"))
_MANIFEST_MODULE = "dsh_render_passes_manifest"

# Blender executes the queue's two --python-expr snippets in separate globals,
# but the same Python process. Do not use an on-disk "latest" pointer as input.
_STATE_MODULE = "dsh_render_passes_capture_state"
_ACTIVE_CAPTURES = sys.modules.setdefault(_STATE_MODULE, types.ModuleType(_STATE_MODULE)).__dict__.setdefault(
    "active", {}
)


def _manifest():
    """按 __file__ 加载同目录 manifest.py（队列尾段与单测两条加载路都成立）。"""
    mod = sys.modules.get(_MANIFEST_MODULE)
    if mod is not None:
        return mod
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(here, "manifest.py")
    mod = types.ModuleType(_MANIFEST_MODULE)
    mod.__dict__["__file__"] = path
    with open(path, encoding="utf-8") as fh:
        exec(compile(fh.read(), path, "exec"), mod.__dict__)
    sys.modules[_MANIFEST_MODULE] = mod
    return mod


# ------------------------------------------------------------------ 纯函数


def assign_index_map(names):
    """可见对象名 → {str(index): name}：按名字排序、1 起（0 留给背景/未分配）。

    映射必须确定性（同名场景每次渲出的整数一致），半张表比没有更危险，所以重名/超上限直接抛。
    """
    ordered = sorted(str(name) for name in names)
    if len(ordered) > MAX_PASS_INDEX:
        raise ValueError("可渲染对象 %d 个超过 Object Index 上限 %d" % (len(ordered), MAX_PASS_INDEX))
    mapping = {}
    seen = set()
    for index, name in enumerate(ordered, 1):
        if not name.strip():
            raise ValueError("对象名为空，无法建立 object_index_map")
        if name in seen:
            raise ValueError("对象名重复，无法建立确定性 object_index_map：%s" % name)
        seen.add(name)
        mapping[str(index)] = name
    return mapping


def renderable_object_names(objects):
    """从当前渲染层候选中过滤对象级 hide_render 与没有可索引表面的类型。"""
    names = []
    for obj in objects or []:
        name = str(getattr(obj, "name", "") or "")
        if not name:
            continue
        if bool(getattr(obj, "hide_render", False)):
            continue
        kind = str(getattr(obj, "type", "") or "")
        if kind in NON_RENDERABLE_TYPES:
            continue
        names.append(name)
    return sorted(names)


def find_raw_file(raw_dir, name, frame):
    """在 raw_dir 里找某 pass 某帧的原始 EXR（兼容 4.x/5.x 及单帧/动画命名差异）。"""
    directory = str(raw_dir or "")
    if not directory or not os.path.isdir(directory):
        return None
    prefix = str(name) + "_"
    token = re.compile(r"(?:^|[^0-9])0*" + str(int(frame)) + r"(?:[^0-9]|$)")
    candidates = []
    try:
        entries = sorted(os.listdir(directory))
    except OSError:
        return None
    for entry in entries:
        if not entry.lower().endswith(".exr"):
            continue
        if not entry.startswith(prefix) and not entry.startswith(str(name)):
            continue
        if token.search(entry):
            candidates.append(os.path.join(directory, entry))
    return candidates[0] if candidates else None


def _channel_pixels(pixels):
    arr = np.asarray(pixels, dtype=np.float32)
    if arr.ndim == 2:
        arr = arr[:, :, None]
    if arr.ndim != 3:
        raise ValueError("原始 pass 像素必须是二维或三维（收到 %d 维）" % arr.ndim)
    if arr.shape[0] <= 0 or arr.shape[1] <= 0:
        raise ValueError("原始 pass 像素尺寸为空")
    return arr[::-1]  # Blender pixels 自下而上 → 数组从上到下


def _depth_scale(value):
    try:
        scale = float(value)
    except (TypeError, ValueError, OverflowError):
        raise ValueError("depth 缺有效场景单位比例；请重新武装并渲染") from None
    if not np.isfinite(scale) or scale <= 0.0:
        raise ValueError("depth 场景单位比例必须为有限正数")
    return scale


def to_depth_array(pixels, meters_per_unit=1.0):
    """原始 RGBA/灰度像素 → 以米计的 float32 深度，保留固定背景标记。"""
    scale = _depth_scale(meters_per_unit)
    arr = _channel_pixels(pixels)
    depth = np.array(arr[:, :, 0], dtype=np.float32, order="C", copy=True)
    if scale != 1.0:
        # EEVEE can encode a miss as the far-clip distance, which is a length
        # and scales normally. Fixed no-hit markers and non-finite values do not.
        hit = np.isfinite(depth) & (depth != DEPTH_NO_HIT)
        with np.errstate(over="raise", invalid="raise"):
            np.multiply(depth, scale, out=depth, where=hit)
    return depth


def to_normal_array(pixels):
    """原始 RGBA 像素 → world normal float32 (h, w, 3)（取 RGB）。"""
    arr = _channel_pixels(pixels)
    channels = arr.shape[2]
    if channels < 3:
        raise ValueError("normal pass 原始像素只有 %d 个通道（需要 RGB）" % channels)
    return np.ascontiguousarray(arr[:, :, :3], dtype=np.float32)


def to_object_index_array(pixels):
    """原始 RGBA 像素 → object_index uint32 2D（取第 0 通道，四舍五入并夹到非负）。"""
    arr = _channel_pixels(pixels)
    raw = np.rint(arr[:, :, 0].astype(np.float64))
    raw = np.nan_to_num(raw, nan=0.0, posinf=0.0, neginf=0.0)
    clipped = np.clip(raw, 0.0, 4294967295.0)
    return np.ascontiguousarray(clipped, dtype=np.uint32)


def finite_range(array):
    """数组里有限值的最小/最大（manifest.value_range）；一个有限值都没有就抛。"""
    arr = np.asarray(array, dtype=np.float64)
    finite = arr[np.isfinite(arr)]
    if finite.size == 0:
        raise ValueError("pass 数组没有任何有限值，无法给出 value_range")
    return [float(finite.min()), float(finite.max())]


def _capture_key(outdir):
    return os.path.normcase(os.path.realpath(_manifest().pass_dir(outdir)))


def _read_capture_meta(directory):
    if directory is None:
        return {}
    try:
        with open(os.path.join(directory, CAPTURE_FILE), encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


# ------------------------------------------------------------------ 薄 bpy 包装


def _bpy():
    """延迟 import bpy：纯函数测试不需要 Blender。"""
    import bpy

    return bpy


def _is_five_x(bpy, scene):
    version = tuple(getattr(getattr(bpy, "app", None), "version", ()) or ())
    if version:
        return version[0] >= 5
    return hasattr(scene, "compositing_node_group") and not hasattr(scene, "node_tree")


def _comp_tree(bpy, scene):
    """拿/建合成器节点树：5.x 用 scene.compositing_node_group，4.x 用 scene.node_tree。"""
    if _is_five_x(bpy, scene):
        tree = getattr(scene, "compositing_node_group", None)
        created = False
        if tree is None:
            groups = getattr(bpy.data, "node_groups", None)
            if groups is None:
                raise RuntimeError("5.x 没有 bpy.data.node_groups，建不了合成器节点组")
            tree = groups.new("DSH_RenderPasses", "CompositorNodeTree")
            scene.compositing_node_group = tree
            created = True
        return tree, True, created
    try:
        scene.use_nodes = True
    except Exception:  # noqa: BLE001
        pass
    tree = getattr(scene, "node_tree", None)
    if tree is None:
        raise RuntimeError("拿不到合成器节点树（scene.node_tree 为空）")
    return tree, False, False


def _tree_update(bpy, scene, vl):
    try:
        vl.update()
    except Exception:  # noqa: BLE001
        pass
    try:
        bpy.context.view_layer.update()
    except Exception:  # noqa: BLE001
        pass


def _norm_socket_name(name):
    return re.sub(r"[^a-z0-9]", "", str(name or "").lower())


def _resolve_socket(rl, pass_name):
    candidates = {_norm_socket_name(item) for item in PASS_SOCKETS.get(pass_name, ())}
    for socket in getattr(rl, "outputs", []) or []:
        if _norm_socket_name(getattr(socket, "name", "")) in candidates:
            return socket
    return None


def _set_format(fmt, **values):
    for key, value in values.items():
        try:
            setattr(fmt, key, value)
        except Exception:  # noqa: BLE001 —— 版本字段差异（media_type 等）不影响主干
            pass


def _configure_output(tree, rl, socket, pass_name, raw_dir, five_x):
    """建一个 File Output 节点接住 Render Layers 的 pass socket。"""
    fo = tree.nodes.new("CompositorNodeOutputFile")
    if five_x:
        fo.directory = raw_dir + os.sep
        fo.file_name = pass_name + "_####"
        _set_format(
            fo.format,
            media_type="IMAGE",
            file_format="OPEN_EXR",
            color_depth="32",
            color_mode="RGBA",
        )
        for attr, value in (("save_as_render", False), ("use_file_extension", True)):
            try:
                setattr(fo, attr, value)
            except Exception:  # noqa: BLE001
                pass
        items = getattr(fo, "file_output_items", None)
        if items is None or not hasattr(items, "new"):
            raise RuntimeError("5.x File Output 节点缺 file_output_items.new")
        item = items.new("RGBA", pass_name)
        try:
            item.override_node_format = False
        except Exception:  # noqa: BLE001
            pass
        try:
            item.save_as_render = False
        except Exception:  # noqa: BLE001
            pass
        target = None
        inputs = getattr(fo, "inputs", None) or []
        for candidate in inputs:
            if getattr(candidate, "name", "") == pass_name:
                target = candidate
                break
        if target is None and inputs:
            target = inputs[0]
    else:
        fo.base_path = raw_dir + os.sep
        _set_format(fo.format, file_format="OPEN_EXR", color_depth="32", color_mode="RGBA")
        slots = getattr(fo, "file_slots", None)
        if slots is None:
            raise RuntimeError("4.x File Output 节点缺 file_slots")
        slot = None
        try:
            if len(slots):
                slot = slots[0]
            elif hasattr(slots, "new"):
                slot = slots.new(pass_name + "_")
        except Exception:  # noqa: BLE001
            slot = None
        if slot is None:
            raise RuntimeError("4.x File Output 节点没有可用 file slot")
        slot.path = pass_name + "_"
        try:
            slot.use_node_format = True
        except Exception:  # noqa: BLE001
            pass
        _set_format(getattr(slot, "format", None), file_format="OPEN_EXR", color_depth="32", color_mode="RGBA")
        inputs = getattr(fo, "inputs", None) or []
        target = inputs[0] if inputs else None
    if target is None:
        raise RuntimeError("File Output 节点没有输入 socket")
    tree.links.new(socket, target)
    return fo


def _ensure_five_x_output(bpy, tree, rl):
    """5.x 新建节点组时补一个 Group Output 终端（最终图像仍能输出，File Output 才会求值）。"""
    try:
        sockets = getattr(tree.interface, "sockets", []) or []
        has_output = any(getattr(s, "in_out", None) == "OUTPUT" for s in sockets)
        if not has_output:
            tree.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        out = tree.nodes.new("NodeGroupOutput")
        image_socket = None
        for socket in getattr(rl, "outputs", []) or []:
            if _norm_socket_name(getattr(socket, "name", "")) == "image":
                image_socket = socket
                break
        if image_socket is not None and len(getattr(out, "inputs", []) or []):
            tree.links.new(image_socket, out.inputs[0])
    except Exception:  # noqa: BLE001 —— 终端失败不阻断 File Output 接线，缺产物仍会被 degraded
        pass


def _build_compositor(bpy, scene, vl, requested, raw_dir):
    errors, armed, sockets = {}, {}, {}
    for name in requested:
        attr = PASS_ATTRS.get(name)
        if not attr:
            continue
        if hasattr(vl, attr):
            try:
                setattr(vl, attr, True)
            except Exception as exc:  # noqa: BLE001
                errors[name] = "启用 %s 失败：%s" % (attr, str(exc)[:120])
        else:
            errors[name] = "当前 ViewLayer 没有 %s 开关（渲染器不支持该 pass？）" % attr
    _tree_update(bpy, scene, vl)
    tree, five_x, created = _comp_tree(bpy, scene)
    rl = tree.nodes.new("CompositorNodeRLayers")
    try:
        rl.scene = scene
    except Exception:  # noqa: BLE001
        pass
    try:
        rl.layer = getattr(vl, "name", "")
    except Exception:  # noqa: BLE001
        pass
    _tree_update(bpy, scene, vl)
    if five_x and created:
        _ensure_five_x_output(bpy, tree, rl)
    for name in requested:
        if name in errors or name not in PASS_ATTRS:
            armed[name] = False
            continue
        socket = _resolve_socket(rl, name)
        if socket is None:
            available = [str(getattr(s, "name", "")) for s in (getattr(rl, "outputs", []) or [])]
            errors[name] = "Render Layers 没有 %s 输出 socket（可用：%s）" % (
                name, ", ".join(available)[:200])
            armed[name] = False
            continue
        try:
            _configure_output(tree, rl, socket, name, raw_dir, five_x)
            armed[name] = True
            sockets[name] = str(getattr(socket, "name", name))
        except Exception as exc:  # noqa: BLE001
            errors[name] = "接线 %s File Output 失败：%s: %s" % (
                name, type(exc).__name__, str(exc)[:160])
            armed[name] = False
    try:
        scene.render.use_compositing = True
    except Exception:  # noqa: BLE001
        pass
    return {"armed": armed, "sockets": sockets, "errors": errors}


def _layer_render_candidates(scene, view_layer):
    root = getattr(view_layer, "layer_collection", None)
    if root is None:
        return getattr(view_layer, "objects", getattr(scene, "objects", ()))
    candidates = set()
    layers = [root]
    while layers:
        layer = layers.pop()
        collection = layer.collection
        if layer.exclude or collection.hide_render:
            continue
        candidates.update(collection.objects)
        layers.extend(layer.children)
    return candidates


def _assign_pass_indices(objects, mapping):
    by_name = {}
    for obj in objects or []:
        by_name[str(getattr(obj, "name", ""))] = obj
    assigned = {}
    for index_text, name in mapping.items():
        obj = by_name.get(name)
        if obj is None:
            continue
        try:
            obj.pass_index = int(index_text)
        except Exception as exc:  # noqa: BLE001
            raise ValueError("设置对象 %s 的 pass_index 失败：%s" % (name, exc))
        assigned[name] = int(index_text)
    return assigned


def _raster_plan(bpy, scene):
    # Only the verified Blender Cycles render pipeline has this exact mapping.
    if tuple(bpy.app.version) not in ((4, 2, 10), (5, 3, 0)):
        return None
    render = scene.render
    if render.engine != "CYCLES" or render.use_multiview:
        return None
    editor = scene.sequence_editor
    if render.use_sequencer and editor is not None:
        strips = getattr(editor, "strips", getattr(editor, "sequences", None))
        if strips is None or len(strips):
            return None
    # A callback can change the camera crop at render time, even at the same raster size.
    if any(getattr(bpy.app.handlers, name, ()) for name in (
        "render_init", "render_pre", "render_post", "render_write", "render_stats", "render_complete",
        "frame_change_pre", "frame_change_post", "depsgraph_update_pre", "depsgraph_update_post",
    )):
        return None

    # BKE_render_resolution uses integer percentage scaling. The render pipeline
    # converts each border edge, multiplying in binary32 before truncation.
    width = render.resolution_x * render.resolution_percentage // 100
    height = render.resolution_y * render.resolution_percentage // 100
    if min(width, height) <= 0:
        return None
    full = [width, height]
    if not (render.use_border and render.use_crop_to_border):
        return {"full_resolution": full, "origin": [0, 0], "size": full}
    bounds = [render.border_min_x, render.border_min_y, render.border_max_x, render.border_max_y]
    if not all(0.0 <= value <= 1.0 for value in bounds):
        return None
    left, bottom, right, top = (
        int(np.float32(value) * np.float32(size))
        for value, size in zip(bounds, (width, height, width, height))
    )
    if not (left < right and bottom < top):
        return None
    return {"full_resolution": full, "origin": [left, height - top], "size": [right - left, top - bottom]}


def _try_raster_plan(bpy, scene, frames):
    if frames[0] != frames[-1]:
        return None
    try:
        return _raster_plan(bpy, scene)
    except (AttributeError, ReferenceError, RuntimeError, TypeError, ValueError, OverflowError):
        return None


def _verified_raster(meta, resolution):
    planned = meta.get("raster_plan")
    if not isinstance(planned, dict) or planned.get("size") != resolution:
        return None
    bpy = _bpy()
    current = _try_raster_plan(bpy, bpy.context.scene, meta["frames"])
    if current is None or current != planned:
        return None
    return {"full_resolution": current["full_resolution"], "origin": current["origin"]}


def _arm_capture(spec, plan, directory):
    manifest = _manifest()
    outdir = spec.get("outdir")
    requested = [str(name) for name in (plan.get("passes") or [])]
    frames = manifest._frames_of(spec)
    raw_dir = os.path.join(directory, RAW_DIR)
    meta = {
        "ok": False,
        "passes": requested,
        "frames": [frames[0], frames[-1]],
        "outdir": directory,
        "raw_dir": raw_dir,
        "index_map": None,
        "armed": {name: False for name in requested},
        "sockets": {},
        "errors": {},
        "engine": None,
        "error": None,
    }
    try:
        os.makedirs(raw_dir, exist_ok=True)
        bpy = _bpy()
        scene = bpy.context.scene
        vl = getattr(bpy.context, "view_layer", None)
        if vl is None:
            vl = scene.view_layers[0]
        meta["engine"] = str(getattr(getattr(scene, "render", None), "engine", "") or "")
        meta["raster_plan"] = _try_raster_plan(bpy, scene, frames)
        objects = _layer_render_candidates(scene, vl)
        names = renderable_object_names(objects)
        mapping = assign_index_map(names)
        _assign_pass_indices(objects, mapping)
        if mapping:
            manifest.save_index_map(mapping, outdir, directory=directory)
        meta["index_map"] = mapping
        if "object_index" in requested and not mapping:
            meta["errors"]["object_index"] = "场景没有可见可渲染对象，无法建立 object_index_map"
        if "depth" in requested:
            try:
                # Snapshot the rendered scene's BU-to-meter factor. Collection
                # must not depend on the live context's units after the render.
                meta["depth_meters_per_unit"] = _depth_scale(scene.unit_settings.scale_length)
            except (AttributeError, ValueError) as exc:
                meta["errors"]["depth"] = str(exc)
        eligible = [name for name in requested if name != "depth" or "depth" not in meta["errors"]]
        comp = _build_compositor(bpy, scene, vl, eligible, raw_dir)
        for name in requested:
            if name == "object_index" and not mapping:
                meta["armed"][name] = False
                continue
            meta["armed"][name] = bool(comp["armed"].get(name))
        meta["sockets"] = comp["sockets"]
        meta["errors"].update(comp["errors"])
        meta["ok"] = True
    except Exception as exc:  # noqa: BLE001 —— 采集失败要留证据，让回执如实 degraded
        meta["ok"] = False
        meta["error"] = "%s: %s" % (type(exc).__name__, str(exc)[:300])
    try:
        manifest._write_json(os.path.join(directory, CAPTURE_FILE), meta)
    except Exception as exc:  # noqa: BLE001
        meta["ok"] = False
        meta["error"] = "写 capture.json 失败：%s: %s" % (type(exc).__name__, str(exc)[:200])
    return meta


def _image_pixels(path):
    bpy = _bpy()
    image = bpy.data.images.load(path, check_existing=False)
    try:
        # 数据 pass（深度/法线/索引）要原始线性数值：Non-Color 避免色彩管理改写。
        try:
            colorspace = getattr(image, "colorspace_settings", None)
            if colorspace is not None:
                colorspace.name = "Non-Color"
        except Exception:  # noqa: BLE001
            pass
        width, height = image.size
        if not width or not height:
            raise ValueError("图像尺寸为空：%s" % path)
        channels = int(getattr(image, "channels", 4) or 4)
        buf = np.empty(int(width) * int(height) * channels, dtype=np.float32)
        image.pixels.foreach_get(buf)
        return buf.reshape((int(height), int(width), channels))
    finally:
        try:
            bpy.data.images.remove(image)
        except Exception:  # noqa: BLE001
            pass


def _finalize_one(manifest, name, frame, meta, directory):
    """把本次捕获的单帧 EXR 落盘；返回 manifest，或可读的缺失/失败原因。"""
    if not meta.get("ok"):
        return None, str(meta.get("error") or "本次没有可用的 pass 采集记录，请重新渲染")
    if not (meta.get("armed") or {}).get(name):
        errors = meta.get("errors") or {}
        return None, str(errors.get(name) or "渲染前没有武装该 pass（采集未就绪）")
    raw_dir = os.path.join(directory, RAW_DIR)
    raw = find_raw_file(raw_dir, name, frame)
    if not raw:
        return None, "渲染没有写出 %s 的原始 pass 文件（frame=%s，目录 %s）" % (name, frame, raw_dir)
    mapping = None
    try:
        pixels = _image_pixels(raw)
        if name == "depth":
            arr = to_depth_array(pixels, meta.get("depth_meters_per_unit"))
        elif name == "normal":
            arr = to_normal_array(pixels)
        else:  # object_index
            mapping = meta.get("index_map")
            if not mapping:
                return None, "object_index 缺 object_index_map（无法把整数像素还原成对象名）"
            arr = to_object_index_array(pixels)
        saved = manifest.save_pass(name, arr, None, frame, value_range=finite_range(arr),
                                   object_index_map=mapping, directory=directory,
                                   raster=_verified_raster(meta, [arr.shape[1], arr.shape[0]]))
    except Exception as exc:  # noqa: BLE001 —— 单个坏 pass 不能带走整份回执
        return None, "%s: %s" % (type(exc).__name__, str(exc)[:200])
    try:
        os.remove(raw)  # Only remove an EXR from this capture's own directory.
    except OSError:
        pass
    return saved, None


def _finalize_pass(manifest, name, frames, meta, directory):
    if name not in manifest.PASS_NAMES:
        return manifest._entry(name, "error", reason="未知的 pass（允许：%s）" % ", ".join(manifest.PASS_NAMES))
    problems = []
    for frame in frames:
        saved, problem = _finalize_one(manifest, name, frame, meta, directory)
        if problem:
            problems.append(problem)
    if problems:
        return manifest._entry(name, "skipped", reason="；".join(problems))
    return manifest._entry(name, "ok", manifest=saved)


def _write_summary(directory, latest_dir, result, meta):
    manifest = _manifest()
    summary = {
        "frame": result.get("frame"),
        "frames": result.get("frames"),
        "outdir": result.get("outdir"),
        "object_index_map": result.get("object_index_map"),
        "manifest_fields": list(manifest.MANIFEST_FIELDS),
        "passes": result.get("passes") or [],
        "capture": {
            "ok": bool(meta.get("ok")),
            "armed": meta.get("armed") or {},
            "errors": meta.get("errors") or {},
            "engine": meta.get("engine"),
            "error": meta.get("error"),
        },
    }
    path = manifest._write_json(os.path.join(directory, SUMMARY_FILE), summary)
    try:
        # A private staging path makes the legacy latest-completion index atomic
        # even if two Blender jobs share the same output directory.
        index = manifest._write_json(os.path.join(directory, "latest.json"), summary)
        os.replace(index, os.path.join(latest_dir, SUMMARY_FILE))
    except OSError as exc:
        result["latest_summary_error"] = str(exc)
    return path


# ------------------------------------------------------------------ 队列尾段入口


def prepare_passes(spec=None):
    """渲染前尾段（PASSES_PLAN）：先写计划，再在 Blender 进程里武装 pass 采集。"""
    spec = spec or {}
    try:
        manifest = _manifest()
        key = _capture_key(spec.get("outdir"))
        _ACTIVE_CAPTURES.pop(key, None)  # A failed prepare also supersedes earlier attempts.
        os.makedirs(key, exist_ok=True)
        directory = tempfile.mkdtemp(prefix="capture-", dir=key)
        _ACTIVE_CAPTURES[key] = directory
        plan = manifest.prepare_passes(spec, directory=directory)
        if not plan.get("ok"):
            return plan
        meta = _arm_capture(spec, plan, directory)
        plan["capture"] = {
            "ok": bool(meta.get("ok")),
            "armed": meta.get("armed") or {},
            "errors": meta.get("errors") or {},
        }
        if not meta.get("ok"):
            plan["ok"] = False
            plan["error"] = meta.get("error") or "采集武装失败"
        return plan
    except Exception as exc:  # noqa: BLE001 —— 尾段失败也要打印标记
        return {"ok": False, "passes": [], "error": "%s: %s" % (
            type(exc).__name__, str(exc)[:300])}


def run_passes(spec=None):
    """渲染后尾段（PASSES）：读回原始 EXR 落 npy+sidecar，再折 manifest 回执（不含数组）。"""
    spec = spec or {}
    try:
        manifest = _manifest()
        latest_dir = _capture_key(spec.get("outdir"))
        directory = _ACTIVE_CAPTURES.pop(latest_dir, None)
        meta = _read_capture_meta(directory)
        requested = [str(name) for name in (spec.get("passes") or [])]
        raw_frames = meta.get("frames")
        if isinstance(raw_frames, (list, tuple)) and len(raw_frames) == 2:
            frames = manifest._frames_of({"frames": raw_frames})
        else:
            frames = manifest._frames_of(spec)
        result = {
            "ok": True,
            "frame": frames[-1],
            "passes": [_finalize_pass(manifest, name, frames, meta, directory) for name in requested],
            "object_index_map": meta.get("index_map") or None,
            "outdir": directory or latest_dir,
        }
        if len(frames) > 1:
            result["frames"] = [frames[0], frames[-1]]
        if directory is not None:
            try:
                result["summary"] = _write_summary(directory, latest_dir, result, meta)
            except Exception as exc:  # noqa: BLE001
                result["summary_error"] = str(exc)[:200]
        result["capture"] = {
            "ok": bool(meta.get("ok")),
            "armed": meta.get("armed") or {},
            "errors": meta.get("errors") or {},
            "raw_dir": meta.get("raw_dir"),
        }
        return result
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "frame": None, "passes": [], "object_index_map": None,
                "error": "%s: %s" % (type(exc).__name__, str(exc)[:300])}
