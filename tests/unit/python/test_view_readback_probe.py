# -*- coding: utf-8 -*-
"""#14 看得到：GPUOffScreen 颜色读回自检探针与 render.opengl 自动兜底（runtime/py/render/view.py）。

现场（上游 #98）：某些驱动/GPU 组合下 off.texture_color.read() 整体失效 —— 静默输出
固定条纹/黑白噪点，接口仍回 ok: true，模型于是"看不到"真实场景且无从察觉。

这里钉住五件事，全部不依赖真 GPU：

1. readback_verdict 是纯函数：纯红 clear 判 ok；全同值 / 灰度塌陷 / 噪点 / 异色 /
   字节数不对各有稳定 code 与可读 why。
2. readback_probe 的缓存：首次真跑、之后走缓存、force=True 重跑；探针自身抛错
   （probe_error）不缓存 —— 瞬时的上下文缺失不该把整个进程钉成"读回不可信"。
3. fallback_for 的降级决策：探针不可信或离屏绘制抛异常 → 降级并给原因；
   mode=render 是兜底终点，永远不再降级（防环）。
4. camera_from_matrices 从 vm/pm 反解临时相机参数：current 模式没有 from/look_at，
   兜底只能靠它保住机位与视野（用独立实现重算 vm/pm，不复用被测代码）。
5. capture() 的降级路径在伪 bpy 里跑得动：三个模式都只走 _capture_render，
   fallback_from 带探针原因、meta.readback_probe 带完整证据；探针正常时一个都不降级。

真机（有 GPU 的 Blender）上的画质属**未覆盖项**：本机没有 Blender GUI/GPU，见 PR 的 Test evidence。
"""
from __future__ import annotations

import importlib
import json
import math
import pathlib
import sys
import types

import pytest

from bpy_stub import install as install_bpy_stub

ROOT = pathlib.Path(__file__).resolve().parents[3]
RUNTIME_PY = ROOT / "runtime" / "py"
KIT = RUNTIME_PY / "core" / "kit.py"

PROBE_W = 8
PROBE_H = 8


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


@pytest.fixture
def clean_cache(view):
    view._READBACK_CACHE.clear()
    yield view._READBACK_CACHE
    view._READBACK_CACHE.clear()


# ---------------------------------------------------------------- 读回判定（纯函数）

def _solid(color, w=PROBE_W, h=PROBE_H):
    return bytes(color) * (w * h)


def _pixels(rows, w=PROBE_W, h=PROBE_H):
    """rows: [(r,g,b)] 或 [(r,g,b,a)] 列表；按序循环填满 w*h 个像素。"""
    out = bytearray()
    for i in range(w * h):
        px = rows[i % len(rows)]
        out += bytes(px if len(px) == 4 else (px[0], px[1], px[2], 255))
    return bytes(out)


def test_pure_red_clear_is_trusted(view):
    v = view.readback_verdict(_solid((255, 0, 0, 255)), PROBE_W, PROBE_H)
    assert v["ok"] is True
    assert v["code"] == "ok"
    assert v["stats"]["mean_r"] == pytest.approx(255.0)
    assert v["stats"]["mean_g"] == pytest.approx(0.0)
    assert v["stats"]["red_margin"] == pytest.approx(255.0)


def test_constant_readback_is_blank_not_silently_ok(view):
    # 全 0 / 全 128 / 全 255 都是"FBO 没真正绘制"，同一条判据
    for color in ((0, 0, 0, 255), (128, 128, 128, 255), (255, 255, 255, 255)):
        v = view.readback_verdict(_solid(color), PROBE_W, PROBE_H)
        assert v["ok"] is False, color
        assert v["code"] == "blank", color
        assert "同一" in v["why"]


def test_grey_readback_is_channel_collapse(view):
    # 颜色通道失效：三通道相同（黑白噪点也落这里 —— R≈G≈B 时只剩亮度）
    grey = _pixels([(0, 0, 0), (255, 255, 255)])
    v = view.readback_verdict(grey, PROBE_W, PROBE_H)
    assert v["ok"] is False
    assert v["code"] == "channel_collapse"
    assert v["stats"]["grey_ratio"] == pytest.approx(1.0)
    assert "颜色通道" in v["why"]


def test_colour_noise_is_reported_as_noise(view):
    # 彩色噪点：三通道各不一样（不是灰度塌陷）且相邻像素狂跳
    pattern = [(0, 255, 0), (255, 0, 0), (0, 0, 255), (255, 255, 0)]
    v = view.readback_verdict(_pixels(pattern), PROBE_W, PROBE_H)
    assert v["ok"] is False
    assert v["code"] == "noise"
    assert v["stats"]["step"] >= 24.0


def test_wrong_colour_is_not_red(view):
    # 固定条纹/异色：画面有内容、不噪、也不是灰度，但 clear 的纯红不在
    ramp = [(0, 0, i) for i in range(256)]
    v = view.readback_verdict(_pixels(ramp), PROBE_W, PROBE_H)
    assert v["ok"] is False
    assert v["code"] == "not_red"
    assert v["stats"]["red_margin"] < 32.0


def test_wrong_buffer_size_is_never_trusted(view):
    # float 读回（每像素 16 字节）与截断读回都不能被当成可信
    v = view.readback_verdict(bytes(PROBE_W * PROBE_H * 16), PROBE_W, PROBE_H)
    assert v["ok"] is False
    assert v["code"] == "buffer_size"
    assert v["stats"]["expected_bytes"] == PROBE_W * PROBE_H * 4
    assert view.readback_verdict(b"", 0, 0)["code"] == "buffer_size"


# ---------------------------------------------------------------- 探针缓存

def test_probe_runs_once_then_serves_the_cache(view, clean_cache):
    calls = []

    def run():
        calls.append(1)
        return _solid((255, 0, 0, 255)), PROBE_W, PROBE_H

    first = view.readback_probe(run=run)
    second = view.readback_probe(run=run)
    assert first["ok"] is True and first["cached"] is False
    assert second["ok"] is True and second["cached"] is True
    assert len(calls) == 1
    assert view.readback_probe(run=run, force=True)["cached"] is False
    assert len(calls) == 2


def test_probe_caches_a_broken_readback(view, clean_cache):
    calls = []

    def run():
        calls.append(1)
        return _pixels([(0, 0, 0), (64, 64, 64), (255, 255, 255)]), PROBE_W, PROBE_H

    assert view.readback_probe(run=run)["code"] == "channel_collapse"
    assert view.readback_probe(run=run)["cached"] is True
    assert len(calls) == 1


def test_probe_error_is_not_cached(view, clean_cache):
    # 探针跑不起来（没有 GL 上下文）是"未知"，不是"读回坏了"：不缓存，等 GUI 起来再试
    calls = []

    def boom():
        calls.append(1)
        raise RuntimeError("no GL context")

    first = view.readback_probe(run=boom)
    second = view.readback_probe(run=boom)
    assert first["ok"] is False and first["code"] == "probe_error"
    assert "no GL context" in first["why"]
    assert len(calls) == 2, "probe_error 不该进缓存"
    assert second.get("cached") is not True


# ---------------------------------------------------------------- 降级决策

def test_no_fallback_when_the_probe_is_healthy(view):
    for mode in ("viewport", "current", "camera"):
        fb = view.fallback_for(mode, {"ok": True, "code": "ok"})
        assert fb == {"fallback": False, "reason": None}, mode


def test_probe_failure_falls_back_in_every_offscreen_mode(view):
    probe = {"ok": False, "code": "channel_collapse", "why": "灰度"}
    for mode in ("viewport", "current", "camera"):
        fb = view.fallback_for(mode, probe)
        assert fb["fallback"] is True, mode
        assert fb["reason"].startswith("readback_probe:channel_collapse"), mode


def test_probe_failure_is_ignored_for_render_mode(view):
    # render 已经是兜底终点：再降级就是环
    fb = view.fallback_for("render", {"ok": False, "code": "noise", "why": "噪点"})
    assert fb == {"fallback": False, "reason": None}


def test_exception_still_falls_back_with_a_readable_reason(view):
    fb = view.fallback_for("viewport", {"ok": True, "code": "ok"}, "RuntimeError: 没有找到 VIEW_3D 区域")
    assert fb["fallback"] is True
    assert "viewport_error" in fb["reason"]
    assert "VIEW_3D" in fb["reason"]


# ---------------------------------------------------------------- 矩阵反解（current 模式的机位）

def _cross(a, b):
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def _norm(v):
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / n for x in v]


def _view_matrix(frm, look, up=(0.0, 0.0, 1.0)):
    """独立重算 world→camera（与 make_view_matrix 同口径，但不复用被测代码）。"""
    d = _norm([look[i] - frm[i] for i in range(3)])
    right = _norm(_cross(d, up))
    up2 = _cross(right, d)
    back = [-d[0], -d[1], -d[2]]
    cols = [right, up2, back]                       # 相机轴在世界里的方向
    a = [[cols[i][j] for j in range(3)] for i in range(3)]   # a = Rᵀ（行就是相机轴）
    b = [-sum(a[i][k] * frm[k] for k in range(3)) for i in range(3)]
    return [a[0] + [b[0]], a[1] + [b[1]], a[2] + [b[2]], [0.0, 0.0, 0.0, 1.0]]


def _proj(w, h, lens=50.0, sensor=36.0, clip=(0.1, 1000.0), ortho_scale=None, shift=(0.0, 0.0)):
    cs, ce = clip
    if w >= h:
        hx = sensor / 2.0
        hy = hx * h / w
    else:
        hy = sensor / 2.0
        hx = hy * w / h
    if ortho_scale is not None:
        sx = ortho_scale
        x_extent = sx if w >= h else sx * w / h
        y_extent = sx * h / w if w >= h else sx
        return [[2.0 / x_extent, 0.0, 2.0 * shift[0], 0.0],
                [0.0, 2.0 / y_extent, 2.0 * shift[1], 0.0],
                [0.0, 0.0, -2.0 / (ce - cs), -(ce + cs) / (ce - cs)],
                [0.0, 0.0, 0.0, 1.0]]
    p00, p11 = lens / hx, lens / hy
    return [[p00, 0.0, 2.0 * shift[0], 0.0],
            [0.0, p11, 2.0 * shift[1], 0.0],
            [0.0, 0.0, -(ce + cs) / (ce - cs), -(2.0 * ce * cs) / (ce - cs)],
            [0.0, 0.0, -1.0, 0.0]]


def test_matrix_inverse_recovers_the_camera_pose(view):
    frm, look = (7.0, -7.0, 5.0), (0.0, 0.0, 1.0)
    inv = view.camera_from_matrices(_view_matrix(frm, look), _proj(960, 540), 960, 540)
    assert inv["from"] == pytest.approx(list(frm), abs=1e-6)
    d = _norm([look[i] - frm[i] for i in range(3)])
    want = [frm[i] + d[i] for i in range(3)]
    assert inv["look_at"] == pytest.approx(want, abs=1e-5)
    assert inv["lens"] == pytest.approx(50.0, abs=1e-6)
    assert inv["ortho"] is False
    assert inv["shift_x"] == pytest.approx(0.0) and inv["shift_y"] == pytest.approx(0.0)


def test_matrix_inverse_recovers_ortho_scale_and_shift(view):
    frm, look = (0.0, 0.0, 12.0), (0.0, 0.0, 0.0)
    pm = _proj(1024, 1024, ortho_scale=12.0, shift=(0.1, -0.05))
    inv = view.camera_from_matrices(_view_matrix(frm, look), pm, 1024, 1024)
    assert inv["ortho"] is True
    assert inv["ortho_scale"] == pytest.approx(12.0, abs=1e-6)
    assert inv["shift_x"] == pytest.approx(0.1, abs=1e-6)
    assert inv["shift_y"] == pytest.approx(-0.05, abs=1e-6)
    assert inv["from"] == pytest.approx(list(frm), abs=1e-6)


def test_matrix_inverse_respects_vertical_sensor_fit(view):
    # 竖构图：AUTO 贴长边（高），lens 只能从 p11 反解
    pm = _proj(540, 960, lens=35.0)
    inv = view.camera_from_matrices(_view_matrix((0.0, -9.0, 0.0), (0.0, 0.0, 0.0)), pm, 540, 960)
    assert inv["lens"] == pytest.approx(35.0, abs=1e-6)


def test_matrix_inverse_rejects_a_degenerate_projection(view):
    with pytest.raises(ValueError):
        view.camera_from_matrices(_view_matrix((0, 0, 5), (0, 0, 0)), [[0.0] * 4] * 4, 64, 64)


# ---------------------------------------------------------------- capture() 的降级路径（伪 bpy）

W, H = 64, 36


def _fake_png(path):
    pathlib.Path(path).write_bytes(b"PNGfakedata" * 4)


@pytest.fixture
def harness(view, monkeypatch):
    """把 capture() 里所有碰 bpy/gpu 的边都换掉，只留降级决策 + 回执组装。"""
    order = []
    seen = {}

    def fake_viewport(s, vm=None, pm=None, width=None, height=None):
        order.append("viewport")
        seen["viewport_spec"] = dict(s)
        w = int(width or s["width"]); h = int(height or s["height"])
        return bytes((10, 20, 30, 255)) * (w * h), {"region": [0, 0, w, h], "shading_used": "SOLID"}

    def fake_render(s):
        order.append("render")
        seen["render_spec"] = dict(s)
        _fake_png(s["path"])
        return None, {"method": "render.opengl", "engine": s["engine"], "output": s["path"]}

    monkeypatch.setattr(view, "_capture_viewport", fake_viewport)
    monkeypatch.setattr(view, "_capture_render", fake_render)
    monkeypatch.setattr(view, "_scene_bbox", lambda: None)
    ident = [[1.0, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
    monkeypatch.setattr(view, "make_view_matrix", lambda *a, **k: [list(r) for r in ident])
    monkeypatch.setattr(view, "make_proj_matrix", lambda *a, **k: [list(r) for r in ident])
    # current 模式的视口与矩阵
    monkeypatch.setattr(view, "_find_view3d", lambda area=None: (None, None, None, None))
    vm = _view_matrix((0.0, -10.0, 2.0), (0.0, 0.0, 1.0))
    pm = _proj(W, H, lens=85.0)
    monkeypatch.setattr(view, "_current_matrices", lambda *a, **k: (vm, pm))
    # camera 模式：假相机 + 直接给矩阵（真机路径由 selftest/E2E 覆盖）
    fake_cam = types.SimpleNamespace(name="CamA", type="CAMERA")
    view.bpy.context.scene.camera = fake_cam

    def fake_camera_matrices(s, scene, cam):
        s["from"] = [0.0, -10.0, 2.0]
        s["look_at"] = [0.0, 0.0, 1.0]
        s["lens"] = 85.0
        return vm, pm, W, H, {"camera": "CamA", "frame": 1, "preview_only": True}

    monkeypatch.setattr(view, "_camera_matrices", fake_camera_matrices)
    return view, order, seen


def _run(view, spec, tmp_path):
    spec["path"] = str(tmp_path / ("%s.png" % spec["mode"]))
    return json.loads(view.capture(json.dumps(spec)))


def _spec(mode):
    return {"mode": mode, "width": W, "height": H, "path": ""}


@pytest.mark.parametrize("mode", ["viewport", "current", "camera"])
def test_trusted_probe_never_falls_back(harness, clean_cache, tmp_path, mode):
    view, order, _seen = harness
    clean_cache["verdict"] = {"ok": True, "code": "ok", "why": "纯红", "stats": {"mean_r": 255.0}}
    out = _run(view, _spec(mode), tmp_path)
    assert order == ["viewport"], "探针正常时不该降级"
    assert out["ok"] is True
    assert out["fallback_from"] is None
    assert out["meta"]["readback_probe"]["ok"] is True
    assert out["meta"]["readback_probe"]["cached"] is True


@pytest.mark.parametrize("mode", ["viewport", "current", "camera"])
def test_broken_readback_falls_back_in_all_three_modes(harness, clean_cache, tmp_path, mode):
    view, order, _seen = harness
    clean_cache["verdict"] = {"ok": False, "code": "channel_collapse", "why": "三通道相同（灰度）",
                              "stats": {"grey_ratio": 1.0}}
    out = _run(view, _spec(mode), tmp_path)
    assert order == ["render"], "读回失真必须直接走 render.opengl（不再先画一张花屏）"
    assert out["ok"] is True
    assert out["mode"] == "render"
    assert out["fallback_from"].startswith("readback_probe:channel_collapse")
    probe = out["meta"]["readback_probe"]
    assert probe["ok"] is False and probe["code"] == "channel_collapse"
    assert out["meta"]["method"] == "render.opengl"


def test_current_mode_fallback_keeps_the_framing(harness, clean_cache, tmp_path):
    # current 模式没有 from/look_at：兜底必须从 vm/pm 反解，否则 render.opengl 会用默认机位
    view, order, seen = harness
    clean_cache["verdict"] = {"ok": False, "code": "noise", "why": "噪点", "stats": {"step": 90.0}}
    out = _run(view, _spec("current"), tmp_path)
    assert order == ["render"]
    assert seen["render_spec"]["from"] == pytest.approx([0.0, -10.0, 2.0], abs=1e-5)
    # 注视点 = 机位 + 单位视线方向（(0,-10,2) → (0,0,1)），不是走到目标点
    aim = _norm([0.0 - 0.0, 0.0 - (-10.0), 1.0 - 2.0])
    assert seen["render_spec"]["look_at"] == pytest.approx(
        [0.0 + aim[0], -10.0 + aim[1], 2.0 + aim[2]], abs=1e-5)
    assert seen["render_spec"]["lens"] == pytest.approx(85.0, abs=1e-5)
    assert out["framing_inverse"] == "ok"


def test_capture_reports_a_hard_error_without_switching_cameras(harness, clean_cache, tmp_path, monkeypatch):
    # 语义错误（PANO / 没有相机）不许被"兜底"成另一个机位
    view, order, _seen = harness
    clean_cache["verdict"] = {"ok": False, "code": "blank", "why": "同一值", "stats": {}}

    def boom(s, scene, cam):
        raise RuntimeError("unsupported: 全景相机（PANO）不支持")

    monkeypatch.setattr(view, "_camera_matrices", boom)
    out = _run(view, _spec("camera"), tmp_path)
    assert order == []
    assert out["ok"] is False
    assert "unsupported" in out["error"] and "PANO" in out["error"]


def test_capture_falls_back_when_the_offscreen_draw_raises(harness, clean_cache, tmp_path, monkeypatch):
    # 老行为要保住：绘制抛异常时 viewport 模式照样降级，原因写进 fallback_from
    view, order, _seen = harness
    clean_cache["verdict"] = {"ok": True, "code": "ok", "why": "纯红", "stats": {}}

    def boom(*a, **k):
        order.append("viewport")
        raise RuntimeError("没有找到 VIEW_3D 区域")

    monkeypatch.setattr(view, "_capture_viewport", boom)
    out = _run(view, _spec("viewport"), tmp_path)
    assert order == ["viewport", "render"]
    assert out["ok"] is True
    assert out["fallback_from"].startswith("viewport_error:")
    assert "VIEW_3D" in out["fallback_from"]
