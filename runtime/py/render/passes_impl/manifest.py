# -*- coding: utf-8 -*-
"""render pass manifest（depth / normal / object_index）：像素只落盘，回执只回 manifest。

台账（issue #15）：

  · 请求的 pass 每个都要一份 manifest：path / frame / resolution / dtype / value_range /
    coord_space / unit / object_index_map；
  · **原始像素数组只落盘**：4K 深度的 float32 有 800 万个数，塞进 tool response 既装不下
    也没人读，回执只给路径 + 元数据；
  · 三态判据在 JS 侧（runtime/execution/render-passes.ts）：这里只报每个 pass 的
    status/manifest/reason，绝不自称通过 —— 缺项由 JS 判 degraded。

字段口径（冻结，顺序即落盘顺序；JS 侧 PASS_MANIFEST_FIELDS 与这里对拍）：

  path             像素文件路径（.npy；数组本体只在这里）
  frame            帧号
  resolution       [width, height]
  dtype            float32 / uint8 / uint16 / uint32
  value_range      [min, max]
  coord_space      camera / world / pixel_topleft / index
  unit             meter / normalized / index
  object_index_map {"1": "Cube", ...}；object_index 必填，其余 pass 允许 null

位置：passes_impl/ 子包（与 channels_impl 同构），不登记 modules.json；
前半段是纯函数（numpy，无 bpy），可直接单测；后半段是薄 bpy 包装，
由队列渲染作业的收尾片段按 __file__ 定位 exec。
"""
import hashlib
import json
import os
import re

import numpy as np

# pass 名只有一个来源：同目录 passes.json（runtime/execution/render-passes.ts 读同一份）。
_PASSES_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "passes.json")
with open(_PASSES_FILE, encoding="utf-8") as _passes_fh:
    PASS_NAMES = tuple(json.load(_passes_fh))

MANIFEST_FIELDS = (
    "path",
    "frame",
    "resolution",
    "dtype",
    "value_range",
    "coord_space",
    "unit",
    "object_index_map",
)
DTYPES = ("float32", "uint8", "uint16", "uint32")
COORD_SPACES = ("camera", "world", "pixel_topleft", "index")
UNITS = ("meter", "normalized", "index")

# 每个 pass 的默认口径：跟别人的数据对得上比"看起来合理"重要，所以名字先钉死。
DEFAULT_META = {
    "depth": {"dtype": "float32", "coord_space": "camera", "unit": "meter"},
    "normal": {"dtype": "float32", "coord_space": "world", "unit": "normalized"},
    "object_index": {"dtype": "uint32", "coord_space": "index", "unit": "index"},
}
INDEX_MAP_FILE = "object_index_map.json"
PLAN_FILE = "plan.json"
_NO_RASTER = object()


# ---------------------------------------------------------------- 纯函数：manifest 契约


def pass_dir(outdir):
    """pass 产物目录：<outdir>/passes（与 channels 的 <outdir>/channels 并列）。"""
    return os.path.join(str(outdir or "."), "passes")


def pass_path(directory, name, frame):
    return os.path.join(directory, "%s_%04d.npy" % (str(name), int(frame)))


def sidecar_path(path):
    """manifest 与像素文件同 stem、同目录：<name>_<frame>.json 挨着 .npy。"""
    return os.path.splitext(str(path))[0] + ".json"


def check_name(name):
    text = str(name or "").strip()
    if text not in PASS_NAMES:
        raise ValueError("未知的 pass：%r（允许：%s）" % (text, ", ".join(PASS_NAMES)))
    return text


def _pair(value, what):
    try:
        first, second = [float(v) for v in value]
    except (TypeError, ValueError):
        raise ValueError("%s 必须是两个数（收到 %r）" % (what, value))
    if not (np.isfinite(first) and np.isfinite(second)):
        raise ValueError("%s 必须是有限数（收到 %r）" % (what, value))
    return first, second


def _resolution(value):
    first, second = _pair(value, "resolution")
    width, height = int(first), int(second)
    if width <= 0 or height <= 0:
        raise ValueError("resolution 必须为正：[width, height]（收到 %r）" % (value,))
    return [width, height]


def _value_range(value):
    low, high = _pair(value, "value_range")
    if high < low:
        raise ValueError("value_range 必须 min <= max（收到 %r）" % (value,))
    return [low, high]


def normalize_index_map(value):
    """{1: "Cube"} / {"1": "Cube"} → {"1": "Cube"}；None → None（非 object_index pass）。

    键必须是非负整数（还原时按 int 查），值必须是非空对象名 —— 半张映射比没有更危险：
    会让"某些像素属于谁"静默错位，所以宁可抛。
    """
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ValueError("object_index_map 必须是 {index: object_name}（收到 %s）"
                         % type(value).__name__)
    out = {}
    for key, name in value.items():
        try:
            index = int(key)
        except (TypeError, ValueError):
            raise ValueError("object_index_map 的键必须是整数：%r" % (key,))
        if index < 0:
            raise ValueError("object_index_map 的键不能为负：%r" % (key,))
        text = str(name or "")
        if not text.strip():
            raise ValueError("object_index_map[%r] 的对象名是空的" % (index,))
        out[str(index)] = text
    return out


def _normalize_raster(value, resolution):
    if not isinstance(value, dict):
        return None
    full, origin = value.get("full_resolution"), value.get("origin")
    if not all(isinstance(pair, (list, tuple)) and len(pair) == 2
               and all(type(number) is int for number in pair) for pair in (full, origin)):
        return None
    if any(offset < 0 or offset + size > extent
           for offset, size, extent in zip(origin, resolution, full)):
        return None
    return {"full_resolution": list(full), "origin": list(origin)}


def manifest_for(name, path, frame, resolution, dtype=None, value_range=None,
                 coord_space=None, unit=None, object_index_map=None, *, raster=_NO_RASTER):
    """八项缺一就抛：「字段悄悄补个默认值」正是把 degraded 洗成 pass 的那条路。"""
    pass_name = check_name(name)
    meta = DEFAULT_META[pass_name]
    path_text = str(path or "").strip()
    if not path_text:
        raise ValueError("path 是空的：像素必须先落盘再出 manifest")
    try:
        frame_no = int(frame)
    except (TypeError, ValueError):
        raise ValueError("frame 必须是整数（收到 %r）" % (frame,))
    if frame_no < 0:
        raise ValueError("frame 不能为负：%r" % (frame,))
    dtype_text = str(dtype or meta["dtype"]).strip()
    if dtype_text not in DTYPES:
        raise ValueError("dtype 只认 %s（收到 %r）" % ("/".join(DTYPES), dtype_text))
    coord = str(coord_space or meta["coord_space"]).strip()
    if coord not in COORD_SPACES:
        raise ValueError("coord_space 只认 %s（收到 %r）" % ("/".join(COORD_SPACES), coord))
    unit_text = str(unit or meta["unit"]).strip()
    if unit_text not in UNITS:
        raise ValueError("unit 只认 %s（收到 %r）" % ("/".join(UNITS), unit_text))
    if value_range is None:
        raise ValueError("value_range 缺失：没有取值域的 pass 产物无法判定怎么读")
    index_map = normalize_index_map(object_index_map)
    if pass_name == "object_index" and not index_map:
        raise ValueError("object_index pass 缺 object_index_map：整数像素无法还原成对象名")
    result = {
        "path": path_text,
        "frame": frame_no,
        "resolution": _resolution(resolution),
        "dtype": dtype_text,
        "value_range": _value_range(value_range),
        "coord_space": coord,
        "unit": unit_text,
        "object_index_map": index_map,
    }
    if raster is not _NO_RASTER:
        result["raster"] = _normalize_raster(raster, result["resolution"])
    return result


def _write_json(path, payload):
    """原子写：先写 .tmp 再 replace，别让半个 manifest 成为下一轮的输入。"""
    tmp = str(path) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2, sort_keys=False)
    os.replace(tmp, path)
    return str(path)


def pass_name_of(path):
    """从产物文件名认 pass 名（object_index_… 里的下划线不能按 split('_') 截）。"""
    base = os.path.basename(str(path))
    for name in PASS_NAMES:
        if base.startswith(name + "_"):
            return name
    raise ValueError("从文件名认不出 pass 名：%s" % base)


def load_manifest(path):
    """读 sidecar manifest 并重新校验（磁盘上的东西不可信）。缺字段直接抛，不给默认。"""
    with open(path, encoding="utf-8") as fh:
        raw = json.load(fh)
    if not isinstance(raw, dict):
        raise ValueError("manifest 不是对象：%s" % path)
    missing = [field for field in MANIFEST_FIELDS if field not in raw]
    if missing:
        raise ValueError("manifest 缺字段 %s：%s" % (",".join(missing), path))
    name = pass_name_of(path)
    result = manifest_for(
        name,
        raw.get("path"),
        raw.get("frame"),
        raw.get("resolution"),
        dtype=raw.get("dtype"),
        value_range=raw.get("value_range"),
        coord_space=raw.get("coord_space"),
        unit=raw.get("unit"),
        object_index_map=raw.get("object_index_map"),
        raster=raw.get("raster", _NO_RASTER),
    )
    digest = raw.get("array_sha256")
    if name == "object_index" and isinstance(digest, str) and re.fullmatch(r"[0-9a-f]{64}", digest):
        result["array_sha256"] = digest
    return result


def save_pass(name, array, outdir, frame, object_index_map=None, dtype=None,
              value_range=None, coord_space=None, unit=None, *, directory=None, raster=_NO_RASTER):
    """像素落盘（.npy）+ sidecar manifest；返回值里**没有数组本体**。

    这是 PR2 采集侧的写入器，PR1 只冻结契约：调用方给什么口径就落什么口径，
    value_range 由调用方算（渲染进程知道自己的深度范围，猜不出来）。
    """
    pass_name = check_name(name)
    arr = np.asarray(array)
    if arr.ndim not in (2, 3):
        raise ValueError("%s 数组必须是二维（normal 可三层），收到 %d 维"
                         % (pass_name, arr.ndim))
    directory = directory or pass_dir(outdir)
    os.makedirs(directory, exist_ok=True)
    path = pass_path(directory, pass_name, frame)
    np.save(path, arr)
    manifest = manifest_for(
        pass_name,
        path,
        frame,
        [int(arr.shape[1]), int(arr.shape[0])],
        dtype=dtype or str(arr.dtype),
        value_range=value_range,
        coord_space=coord_space,
        unit=unit,
        object_index_map=object_index_map,
        raster=raster,
    )
    if pass_name == "object_index":
        with open(path, "rb") as pixels:
            manifest["array_sha256"] = hashlib.file_digest(pixels, "sha256").hexdigest()
    _write_json(sidecar_path(path), manifest)
    return manifest


def save_index_map(value, outdir, *, directory=None):
    """整场景的 object_index 映射落盘：run_passes 从同一个文件读回来（空表直接拒）。"""
    mapping = normalize_index_map(value)
    if not mapping:
        raise ValueError("object_index_map 为空：空表等于没有映射")
    directory = directory or pass_dir(outdir)
    os.makedirs(directory, exist_ok=True)
    return _write_json(os.path.join(directory, INDEX_MAP_FILE), mapping)


def _read_index_map(directory):
    """<outdir>/passes/object_index_map.json：整场景一张表，缺失就是缺失（不编空表）。"""
    path = os.path.join(directory, INDEX_MAP_FILE)
    if not os.path.exists(path):
        return None
    with open(path, encoding="utf-8") as fh:
        return normalize_index_map(json.load(fh))


def _entry(name, status, manifest=None, reason=None):
    return {
        "name": str(name),
        "status": str(status),
        "manifest": manifest,
        "reason": None if reason is None else str(reason),
    }


def collect(requested, directory, frame):
    """按请求顺序折每个 pass 的 status/manifest/reason（有产物才 ok，缺就说缺在哪）。"""
    entries = []
    for raw in requested or []:
        name = str(raw)
        if name not in PASS_NAMES:
            entries.append(_entry(name, "error", reason="未知的 pass（允许：%s）" % ", ".join(PASS_NAMES)))
            continue
        path = pass_path(directory, name, frame)
        sidecar = sidecar_path(path)
        if not os.path.exists(sidecar):
            entries.append(_entry(
                name,
                "skipped",
                reason="没有落盘的 manifest：%s（采集侧没有写这个 pass）" % sidecar,
            ))
            continue
        try:
            manifest = load_manifest(sidecar)
            if not os.path.exists(manifest["path"]):
                raise ValueError("manifest 指向的像素文件不存在：%s" % manifest["path"])
        except Exception as exc:  # noqa: BLE001 —— 一条坏 pass 不能带走整份回执
            entries.append(_entry(name, "error", reason="%s: %s" % (
                type(exc).__name__, str(exc)[:300])))
            continue
        entries.append(_entry(name, "ok", manifest=manifest))
    return entries


# ---------------------------------------------------------------- 薄 bpy 包装（渲染作业尾段）


def _bpy():
    """延迟 import bpy：纯函数部分在无 Blender 环境（pytest）里也要可用。"""
    import bpy

    return bpy


def _current_frame():
    return int(getattr(_bpy().context.scene, "frame_current", 1) or 1)


def _frame_of(spec):
    given = spec.get("frame")
    if given is None or str(given).strip() == "":
        return _current_frame()
    return int(given)


def _frames_of(spec):
    """解析要计划/核验的帧序列：显式 frames=[start, end] 优先，避免前后尾段帧号错位。"""
    raw = spec.get("frames")
    if isinstance(raw, (list, tuple)) and len(raw) == 2:
        start, end = int(raw[0]), int(raw[1])
        return list(range(start, end + 1)) if end >= start else [start]
    return [_frame_of(spec)]


def _collect_frames(requested, directory, frames):
    """单帧走原 collect；多帧逐帧校验，任一帧缺失或损坏即标 skipped/error。"""
    if len(frames) == 1:
        return collect(requested, directory, frames[0])
    out = []
    for raw in requested or []:
        name = str(raw)
        if name not in PASS_NAMES:
            out.append(_entry(name, "error", reason="未知的 pass（允许：%s）" % ", ".join(PASS_NAMES)))
            continue
        last_manifest, failed = None, None
        for f in frames:
            item = collect([name], directory, f)[0]
            if item["status"] != "ok":
                failed = item
                break
            last_manifest = item["manifest"]
        out.append(failed if failed is not None else _entry(name, "ok", manifest=last_manifest))
    return out


def prepare_passes(spec=None, *, directory=None):
    """渲染前尾段：确认 pass 词表并写下本次计划（PR2 的采集侧照它写产物）。"""
    spec = spec or {}
    try:
        requested = [check_name(name) for name in (spec.get("passes") or [])]
        directory = directory or pass_dir(spec.get("outdir"))
        os.makedirs(directory, exist_ok=True)
        frames = _frames_of(spec)
        frame = frames[0]
        plan = {
            "passes": requested,
            "frame": frame,
            "frames": [frames[0], frames[-1]],
            "outdir": directory,
            "manifest_fields": list(MANIFEST_FIELDS),
            "file": spec.get("file"),
        }
        path = _write_json(os.path.join(directory, PLAN_FILE), plan)
        return {"ok": True, "passes": requested, "frame": frame,
                "frames": [frames[0], frames[-1]], "plan": path}
    except Exception as exc:  # noqa: BLE001 —— 尾段失败也要打印标记，不能让作业静默没有证据
        return {"ok": False, "passes": [], "error": "%s: %s" % (
            type(exc).__name__, str(exc)[:300])}


def run_passes(spec=None):
    """渲染后尾段：把已落盘的 pass 产物折成 manifest 回执（**不含像素数组**）。"""
    spec = spec or {}
    requested = [str(name) for name in (spec.get("passes") or [])]
    try:
        directory = pass_dir(spec.get("outdir"))
        frames = _frames_of(spec)
        index_map = _read_index_map(directory)
        entries = _collect_frames(requested, directory, frames)
        out = {
            "ok": True,
            "frame": frames[-1],
            "passes": entries,
            "object_index_map": index_map,
            "outdir": directory,
        }
        if len(frames) > 1:
            out["frames"] = [frames[0], frames[-1]]
        return out
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "frame": None, "passes": [], "object_index_map": None,
                "error": "%s: %s" % (type(exc).__name__, str(exc)[:300])}
