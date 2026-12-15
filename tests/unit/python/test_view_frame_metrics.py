# -*- coding: utf-8 -*-
"""#17 真机回归：透视标定 focus 按目标/ROI（look_at）中心，而不是整场景 bbox 中心。

真机 ROI 证据：ROI={center:[0,0,0.5],radius:0.0005} 时后端旧口径 focus 拿到场景 bbox 中心（0.278m）→
px_per_mm=5.1134，1mm 细节仅 5.11px <8px，建议 roi 回喂后仍误报；按 ROI 中心 focus≈0.004818m
→ 约 295 px/mm（建议 roi 的保守估算仍写 890px），1mm 细节够读、不再告警。
"""
from __future__ import annotations

import importlib
import math
import pathlib
import sys
import types

import pytest

from bpy_stub import install as install_bpy_stub

ROOT = pathlib.Path(__file__).resolve().parents[3]
RUNTIME_PY = ROOT / "runtime" / "py"
KIT = RUNTIME_PY / "core" / "kit.py"


def _boot_kernel() -> None:
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules["dsh_rt_kernel"] = kernel
    with open(KIT, encoding="utf-8") as fh:
        exec(compile(fh.read(), str(KIT), "exec"), {})


@pytest.fixture(scope="module")
def view():
    install_bpy_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    _boot_kernel()
    for name in [n for n in sys.modules if n == "render" or n.startswith("render.")]:
        del sys.modules[name]
    sys.path.insert(0, str(RUNTIME_PY))
    try:
        yield importlib.import_module("render.view")
    finally:
        sys.path.remove(str(RUNTIME_PY))
        for name in [n for n in sys.modules if n == "render" or n.startswith("render.")]:
            del sys.modules[name]
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved


def _ppm(focus: float, width: int = 1024, lens: float = 50.0, sensor: float = 36.0) -> float:
    return width / (2.0 * focus * (sensor * 0.5 / lens) * 1000.0)


def test_roi_focus_uses_look_at_not_scene_bbox_center(view):
    s = view._spec({"mode": "viewport", "from": [0.639632, -0.639632, 1.011706],
                    "look_at": [0, 0, 0.5], "lens": 50, "width": 1024, "height": 576})
    # 场景 bbox 中心故意偏离 ROI 中心（旧口径会拿它算 focus）
    bbox = {"center": [0, 0, 0.15], "span": 1.2, "min": [-0.6, -0.6, -0.45],
            "max": [0.6, 0.6, 0.75], "objects": 1}
    m = view._frame_metrics(s, bbox)
    want_focus = math.dist(s["from"], s["look_at"])
    assert want_focus == pytest.approx(1.0392796, abs=1e-5)
    assert m["focus_distance"] == pytest.approx(want_focus, abs=1e-5)
    assert m["px_per_mm"] == pytest.approx(_ppm(want_focus), abs=1e-3)
    assert m["px_per_mm"] < 5.1134, "旧口径（bbox 中心）会得到 5.1134"


def test_suggested_closeup_roi_recalibrates_above_8px(view):
    s = view._spec({"mode": "viewport", "from": [0.002965, -0.002965, 0.502372],
                    "look_at": [0, 0, 0.5], "lens": 50, "width": 1024, "height": 576})
    bbox = {"center": [0, 0, 0.15], "span": 1.2, "objects": 1}
    m = view._frame_metrics(s, bbox)
    want_focus = math.dist(s["from"], s["look_at"])
    assert want_focus == pytest.approx(0.0048179, abs=1e-6)
    assert m["focus_distance"] == pytest.approx(want_focus, abs=1e-6)
    assert m["px_per_mm"] == pytest.approx(_ppm(want_focus), abs=0.1)
    assert m["px_per_mm"] > 8.0 / 1.0, "1 mm 细节在建议 ROI 下必须 ≥8px"
    assert m["px_per_mm"] < 5.1134 * 100, "但也不能把整场景中心误当 ROI 中心"


def test_camera_and_current_keep_scene_bbox_center_focus(view):
    # camera 的 look_at 是单位前向点、current 的 look_at 可能是默认值：沿用 bbox 中心口径。
    for mode in ("camera", "current"):
        s = view._spec({"mode": mode, "from": [0, 0, 5], "look_at": [0, 0, 4.0],
                        "lens": 50, "width": 1024, "height": 576})
        bbox = {"center": [0, 0, 0], "span": 2.0, "objects": 1}
        m = view._frame_metrics(s, bbox)
        assert m["focus_distance"] == pytest.approx(5.0, abs=1e-5)
        assert m["px_per_mm"] == pytest.approx(_ppm(5.0), abs=1e-3)

