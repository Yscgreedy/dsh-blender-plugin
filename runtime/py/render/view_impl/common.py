# -*- coding: utf-8 -*-
"""Shared constants, kernel access, spec parsing, PNG writer, and 3D viewport lookup for view_impl."""
import json
import math
import os
import re
import struct
import sys
import tempfile
import time
import zlib

import bpy
from dsh_kernel_boot import kernel_or_none, require_kit

VIEW_VERSION = 4

# 近空帧的 PNG 字节阈值（v0.9.4）：**低于它才自动**跑一次诊断三项。
# 为什么要这个阈值：诊断（coverage / scene_bbox / objects_in_frame）实测 403 物体 560px 要 63 ms、
# 1120px 137 ms、2240px 488 ms，而真正的绘制 + 显存读回只有 ~22 ms ⇒ 正常帧不该每次白付。
# 但"瞄空"的告警不能丢：近空帧的 PNG 会压得极小（实测本机带网格线的一帧 560×315 = 37,908 B），
# 所以用字节数当机械判据，近空帧自动补跑诊断 → frame_looks_empty 照旧触发。
EMPTY_PNG_BYTES = 8000

# 默认输出到 Blender 本机临时目录（分享版不假设固定路径；正常调用时引擎会传
# path = 配置里的工作目录，这里只是兜底）。
WIN_DEFAULT = os.path.join(tempfile.gettempdir(), "dsh_view_capture.png")

PROBE_SIZE = 8
PROBE_MIN_RED = 96.0
PROBE_MIN_MARGIN = 32.0
PROBE_GREY_TOL = 2
PROBE_GREY_RATIO = 0.98
PROBE_NOISE_STEP = 24.0

_KIT = require_kit("view")
_kernel = kernel_or_none

_FACADE_MODS = ("render.view", "runtime.py.render.view")


def _kit():
    """Return the active kernel kit (re-resolves when tests swap the runtime kernel)."""
    return require_kit("view")


def _j(obj):
    return _kit().j(obj)


def _hook(name, default):
    """Resolve a symbol through the public view facade when imported as a module (allows test monkeypatching)."""
    for mod_name in _FACADE_MODS:
        mod = sys.modules.get(mod_name)
        if mod is not None and name in vars(mod):
            return vars(mod)[name]
    return default


# ---------------------------------------------------------------- 坐标解析
_VEC_SPLIT = re.compile(r"[,\s;]+")


def _vec3(value, default, field="vector"):
    """字符串 "7,-7,5" / "[7,-7,5]" 与数组 [7,-7,5] 都收 → [x,y,z]。
    现场 bug（3.2.0-alpha.1）：_spec 曾 [float(v) for v in frm] 迭代字符串 → float(",") ValueError
    → custom 取帧 502。失败一律报**原串**，否则远程只看到逗号。
    """
    raw = value
    if isinstance(value, str):
        body = value.strip().strip("[]()")
        value = [part for part in _VEC_SPLIT.split(body) if part]
    if value is None:
        return [float(v) for v in default]
    try:
        out = [float(v) for v in value]
        if len(out) != 3:
            raise ValueError("需要 3 个分量")
        return out
    except (TypeError, ValueError):
        raise ValueError("%s 解析失败：%r —— 要 3 个数字，形如 '7,-7,5' 或 [7,-7,5]" % (field, raw))


def _apply_view_shading(shading, mode):
    """文档 shading 枚举 → Blender View3DShading 实际属性。

    现场（Blender 5.3 GUI）：`space.shading.type` 的枚举只有 WIREFRAME/SOLID/RENDERED，
    没有 MATERIAL —— 设 type="MATERIAL" 会抛 TypeError 并让整帧降级。MATERIAL 语义是
    「实体模式 + 材质色」，所以映射到 type=SOLID + color_type=MATERIAL；其余枚举直设。
    """
    m = str(mode or "").strip().upper()
    if m == "MATERIAL":
        shading.type = "SOLID"
        shading.color_type = "MATERIAL"
        return
    if m in ("WIREFRAME", "SOLID", "RENDERED"):
        shading.type = m
        return
    raise ValueError("shading 只接受 WIREFRAME | SOLID | MATERIAL | RENDERED，收到 %r" % (mode,))


# ---------------------------------------------------------------- PNG 直写

def write_png(path, w, h, rgba, flip=True):
    """rgba: 顶层→底层顺序的 RGBA8 字节流（len = w*h*4）。

    直接写 PNG（不经过 bpy.data.images）的原因：GPU 帧缓冲读回来的是**已经 sRGB 编码**的 8bit 值，
    走 image.pixels（线性语义）再保存会被二次 gamma 编码。直写字节 = 所见即所得，且省掉一次色彩空间猜测。
    """
    raw = bytearray()
    stride = w * 4
    rng = range(h - 1, -1, -1) if flip else range(h)
    for y in rng:
        raw.append(0)  # filter type 0
        raw += rgba[y * stride:(y + 1) * stride]

    def _chunk(t, body):
        return struct.pack(">I", len(body)) + t + body + struct.pack(">I", zlib.crc32(t + body) & 0xFFFFFFFF)

    png = (b"\x89PNG\r\n\x1a\n"
           + _chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
           + _chunk(b"IDAT", zlib.compress(bytes(raw), 6))
           + _chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(png)
    return len(png)


# ---------------------------------------------------------------- 视口定位

def _find_view3d(area_index=None):
    """返回 (window, area, region, space_view3d)；找不到 3D 视口时报错说明。"""
    wm = bpy.context.window_manager
    cands = []
    for win in wm.windows:
        scr = win.screen
        if scr is None:
            continue
        for a in scr.areas:
            if a.type == "VIEW_3D":
                cands.append((win, a))
    if not cands:
        raise RuntimeError("没有找到 VIEW_3D 区域：需要在 GUI 模式下打开一个 3D 视口（后台 -b 模式无法用它）")
    win, area = cands[0] if area_index is None else cands[min(max(0, int(area_index)), len(cands) - 1)]
    reg = next((r for r in area.regions if r.type == "WINDOW"), None)
    if reg is None:
        raise RuntimeError("VIEW_3D 区域没有 WINDOW 子区域")
    return win, area, reg, area.spaces.active


def _spec(spec):
    s = dict(spec or {})
    frm = s.get("from") or s.get("loc") or s.get("location")
    look = s.get("look_at") or s.get("target") or s.get("to")
    w = int(s.get("width") or (s.get("resolution") or [960, 540])[0])
    h = int(s.get("height") or (s.get("resolution") or [960, 540])[1])
    return {
        # 字符串 "7,-7,5" 与数组 [7,-7,5] 都收；解析失败报原串（见 _vec3）
        "from": _vec3(frm, [7.0, -7.0, 5.0], "from"),
        "look_at": _vec3(look, [0.0, 0.0, 1.0], "look_at"),
        "lens": float(s.get("lens", 50.0)),
        "sensor": float(s.get("sensor_width", s.get("sensor", 36.0))),
        "sensor_fit": str(s.get("sensor_fit", "AUTO")),
        "clip_start": float(s.get("clip_start", 0.1)),
        "clip_end": float(s.get("clip_end", 1000.0)),
        "ortho": bool(s.get("ortho", False)),
        "ortho_scale": float(s.get("ortho_scale", 10.0)),
        "shift_x": float(s.get("shift_x", 0.0)),
        "shift_y": float(s.get("shift_y", 0.0)),
        "width": max(16, min(4096, w)),
        "height": max(16, min(4096, h)),
        "mode": str(s.get("mode", "viewport")),
        "camera": s.get("camera"),
        "max_size": int(s.get("max_size") or 0),
        "engine": str(s.get("engine", "BLENDER_WORKBENCH")),
        "shading": s.get("shading"),
        "overlays": s.get("overlays"),
        # #17 PR3：只读高对比检视预设（出图后逐项还原并回读校验）
        "preset": None if s.get("preset") is None else str(s.get("preset")).strip().lower(),
        "color_management": bool(s.get("color_management", True)),
        "background": bool(s.get("background", True)),
        "path": str(s.get("path") or _hook("WIN_DEFAULT", WIN_DEFAULT)),
        "area": None if s.get("area") is None else int(s.get("area")),
        "clear": s.get("clear", [0.05, 0.05, 0.05, 1.0]),
        # v0.9.4：默认**不跑**诊断三项（省 45–490 ms/次）；true = 强制每次跑
        "diagnostics": bool(s.get("diagnostics", False)),
        # v4：自动取景与标定（反馈 6）
        "fit": s.get("fit", s.get("fit_object")),
        "fit_margin": float(s.get("fit_margin") or 1.15),
        "aspect": str(s.get("aspect") or ""),
        "resize": bool(s.get("resize", False)),
        "ortho_given": "ortho" in dict(spec or {}),
    }



def _projection_input_error(spec):
    fields = ("from", "look_at", "lens", "sensor", "clip_start", "clip_end", "ortho_scale", "shift_x", "shift_y")
    for field in fields:
        values = spec[field] if field in ("from", "look_at") else (spec[field],)
        if not all(map(math.isfinite, values)):
            return {"ok": False, "verdict": "fail", "code": "invalid_params", "verdict_reason": "invalid_projection",
                    "field": field, "error": "%s 必须是有限数（相机投影）" % field}
    return None


def targets():
    """列出所有 3D 视口（area 索引 → 是否可获得 region/着色模式），供选视角用。"""
    out = []
    wm = bpy.context.window_manager
    i = 0
    for win in wm.windows:
        scr = win.screen
        if scr is None:
            continue
        for a in scr.areas:
            if a.type == "VIEW_3D":
                reg = next((r for r in a.regions if r.type == "WINDOW"), None)
                sp = a.spaces.active
                out.append({"index": i, "window": [win.width, win.height],
                            "area": [a.x, a.y, a.width, a.height],
                            "region": None if reg is None else [reg.x, reg.y, reg.width, reg.height],
                            "shading": getattr(sp.shading, "type", None),
                            "overlays": bool(getattr(sp.overlay, "show_overlays", False)),
                            "is_active": bool(getattr(sp, "region_3d", None) and sp.region_3d.is_perspective is not None)})
                i += 1
    return _j({"ok": True, "count": len(out), "targets": out})


def _win_path(p):
    """把 WSL 路径换成 Blender（Windows）能用的形态：优先用内核里的 K.win_path。"""
    K = _kernel()
    try:
        if K is not None and hasattr(K, "win_path"):
            return K.win_path(str(p))
    except Exception:
        pass
    return str(p)


__all__ = [
    "EMPTY_PNG_BYTES",
    "PROBE_GREY_RATIO",
    "PROBE_GREY_TOL",
    "PROBE_MIN_MARGIN",
    "PROBE_MIN_RED",
    "PROBE_NOISE_STEP",
    "PROBE_SIZE",
    "VIEW_VERSION",
    "WIN_DEFAULT",
    "_KIT",
    "_VEC_SPLIT",
    "_find_view3d",
    "_hook",
    "_j",
    "_kernel",
    "_kit",
    "_spec",
    "_vec3",
    "_win_path",
    "bpy",
    "json",
    "os",
    "targets",
    "time",
    "write_png",
]
