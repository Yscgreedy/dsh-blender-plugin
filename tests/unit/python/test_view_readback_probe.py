# -*- coding: utf-8 -*-
"""#14 看得到：GPUOffScreen 颜色读回自检探针与 render.opengl 自动兜底（runtime/py/render/view.py）。

现场（上游 #98）：某些驱动/GPU 组合下 off.texture_color.read() 整体失效 —— 静默输出固定条纹/
黑白噪点，接口仍回 ok: true，模型于是"看不到"真实场景且无从察觉。

这里钉住六件事，全部不依赖真 GPU：

1. readback_verdict 纯函数：纯红 clear 判 ok；全同值 / 灰度塌陷 / 噪点 / 异色 / 字节数不对各有
   稳定 code 与可读 why。
2. readback_probe 的缓存（get / clear 走 accessor）：首次真跑、之后走缓存、force=True 重跑；
   探针自身抛错（probe_error）不缓存。
3. fallback_for 的降级决策：探针不可信或离屏绘制抛异常 → 降级并给原因；mode=render 是兜底终点。
4. camera_from_matrices 从 vm/pm 反解临时相机参数：current 模式没有 from/look_at，
   兜底只能靠它保住机位与视野（用独立实现重算 vm/pm 对拍）。
5. capture() 的回执：三种模式都只走 _capture_render、产物确实来自 render 分支、meta.fallback_from /
   meta.readback_probe 有证据、verdict=degraded；探针健康时一个都不降级；current / camera 拿不到
   可信机位时 fail-closed（framing_unavailable），绝不拿 spec 默认机位冒充。
6. selftest() 能在没有 GPU 的 CI 里被驱动，并暴露探针字段与降级决策（它不是"第四层测试"，
   见 tests/README.md：selftest 不算独立测试层）。

真机（有 GPU 的 Blender）画质与驱动差异属**未覆盖项**，见 PR 的 Test evidence。
"""
from __future__ import annotations

import importlib
import json
import math
import pathlib
import struct
import sys
import types
import zlib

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


@pytest.fixture(autouse=True)
def clean_cache(view):
    view.readback_cache_clear()
    yield
    view.readback_cache_clear()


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
    pattern = [(0, 255, 0), (255, 0, 0), (0, 0, 255), (255, 255, 0)]
    v = view.readback_verdict(_pixels(pattern), PROBE_W, PROBE_H)
    assert v["ok"] is False
    assert v["code"] == "noise"
    assert v["stats"]["step"] >= 24.0


def test_wrong_colour_is_not_red(view):
    ramp = [(0, 0, i) for i in range(256)]
    v = view.readback_verdict(_pixels(ramp), PROBE_W, PROBE_H)
    assert v["ok"] is False
    assert v["code"] == "not_red"
    assert v["stats"]["red_margin"] < 32.0


def test_wrong_buffer_size_is_never_trusted(view):
    v = view.readback_verdict(bytes(PROBE_W * PROBE_H * 16), PROBE_W, PROBE_H)
    assert v["ok"] is False
    assert v["code"] == "buffer_size"
    assert v["stats"]["expected_bytes"] == PROBE_W * PROBE_H * 4
    assert view.readback_verdict(b"", 0, 0)["code"] == "buffer_size"


# ---------------------------------------------------------------- 探针缓存（accessor）

def test_probe_runs_once_then_serves_the_cache(view):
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


def test_probe_caches_a_broken_readback(view):
    calls = []

    def run():
        calls.append(1)
        return _pixels([(0, 0, 0), (64, 64, 64), (255, 255, 255)]), PROBE_W, PROBE_H

    assert view.readback_probe(run=run)["code"] == "channel_collapse"
    assert view.readback_probe(run=run)["cached"] is True
    assert len(calls) == 1


def test_probe_error_is_not_cached(view):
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


def test_cache_accessor_gets_and_clears(view):
    assert view.readback_cache_get() is None
    view.readback_probe(run=lambda: (_solid((255, 0, 0, 255)), PROBE_W, PROBE_H))
    cached = view.readback_cache_get()
    assert cached["code"] == "ok" and cached["ok"] is True
    view.readback_cache_clear()
    assert view.readback_cache_get() is None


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
    fb = view.fallback_for("render", {"ok": False, "code": "noise", "why": "噪点"})
    assert fb == {"fallback": False, "reason": None}


def test_exception_still_falls_back_with_a_readable_reason(view):
    fb = view.fallback_for("viewport", {"ok": True, "code": "ok"}, "RuntimeError: 没有找到 VIEW_3D 区域")
    assert fb["fallback"] is True
    assert "viewport_error" in fb["reason"]
    assert "VIEW_3D" in fb["reason"]


# ---------------------------------------------------------------- 矩阵反解（current 的机位）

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
    pm = _proj(540, 960, lens=35.0)
    inv = view.camera_from_matrices(_view_matrix((0.0, -9.0, 0.0), (0.0, 0.0, 0.0)), pm, 540, 960)
    assert inv["lens"] == pytest.approx(35.0, abs=1e-6)


def test_matrix_inverse_rejects_a_degenerate_projection(view):
    with pytest.raises(ValueError):
        view.camera_from_matrices(_view_matrix((0, 0, 5), (0, 0, 0)), [[0.0] * 4] * 4, 64, 64)


# ---------------------------------------------------------------- capture() 降级路径（伪 bpy）

W, H = 64, 36
EYE = (0.0, -10.0, 2.0)
TARGET = (0.0, 0.0, 1.0)
LENS = 85.0


def _decode_png(data):
    """最小 PNG 解码：返回 ((w, h), 左上角像素 RGBA)，用来证明产物真的来自 render 分支。"""
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    pos, size, idat = 8, None, bytearray()
    while pos < len(data):
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        kind = data[pos + 4:pos + 8]
        body = data[pos + 8:pos + 8 + length]
        if kind == b"IHDR":
            size = struct.unpack(">II", body[:8])
        elif kind == b"IDAT":
            idat += body
        pos += 12 + length
    raw = zlib.decompress(bytes(idat))
    return size, tuple(raw[1:5])      # 首行无过滤字节偏移，纯色图首像素即代表整图


@pytest.fixture
def harness(view, monkeypatch):
    """把 capture() 里所有碰 bpy/gpu 的边都换掉，只留降级决策 + 回执组装。"""
    order = []
    seen = {}
    marker = {"rgba": bytes((255, 0, 0, 255)) * 64, "size": 8}

    def fake_viewport(s, vm=None, pm=None, width=None, height=None):
        order.append("viewport")
        seen["viewport_spec"] = dict(s)
        w = int(width or s["width"]); h = int(height or s["height"])
        return bytes((10, 20, 30, 255)) * (w * h), {"region": [0, 0, w, h], "shading_used": "SOLID"}

    def fake_render(s):
        order.append("render")
        seen["render_spec"] = dict(s)
        size = marker["size"]
        seen["render_png_bytes"] = view.write_png(s["path"], size, size, marker["rgba"])
        return None, {"method": "render.opengl", "engine": s["engine"], "output": s["path"]}

    monkeypatch.setattr(view, "_capture_viewport", fake_viewport)
    monkeypatch.setattr(view, "_capture_render", fake_render)
    monkeypatch.setattr(view, "_scene_bbox", lambda: None)
    ident = [[1.0, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
    monkeypatch.setattr(view, "make_view_matrix", lambda *a, **k: [list(r) for r in ident])
    monkeypatch.setattr(view, "make_proj_matrix", lambda *a, **k: [list(r) for r in ident])
    seen["vm"] = _view_matrix(EYE, TARGET)
    seen["pm"] = _proj(W, H, lens=LENS)
    monkeypatch.setattr(view, "_find_view3d", lambda area=None: (None, None, None, None))
    monkeypatch.setattr(view, "_current_matrices", lambda *a, **k: (seen["vm"], seen["pm"]))
    fake_cam = types.SimpleNamespace(name="CamA", type="CAMERA")
    view.bpy.context.scene.camera = fake_cam

    def fake_camera_matrices(s, scene, cam):
        s["from"] = list(EYE)
        s["look_at"] = list(TARGET)
        s["lens"] = LENS
        return seen["vm"], seen["pm"], W, H, {"camera": "CamA", "frame": 1, "preview_only": True}

    monkeypatch.setattr(view, "_camera_matrices", fake_camera_matrices)
    return view, order, seen


BROKEN = {"ok": False, "code": "channel_collapse", "why": "三通道相同（灰度）", "stats": {"grey_ratio": 1.0}}
HEALTHY = {"ok": True, "code": "ok", "why": "纯红", "stats": {"mean_r": 255.0}}


def _spec(mode, **extra):
    spec = {"mode": mode, "width": W, "height": H, "path": ""}
    spec.update(extra)
    return spec


def _run(view, spec, tmp_path, probe=None):
    spec["path"] = str(tmp_path / ("%s.png" % spec["mode"]))
    return json.loads(view.capture(json.dumps(spec), probe=probe))


@pytest.mark.parametrize("mode", ["viewport", "current", "camera"])
def test_trusted_probe_never_falls_back(harness, tmp_path, mode):
    view, order, _seen = harness
    out = _run(view, _spec(mode), tmp_path, probe=HEALTHY)
    assert order == ["viewport"], "探针正常时不该降级"
    assert out["ok"] is True
    assert out["verdict"] == "pass"
    assert out["meta"]["fallback_from"] is None
    assert "fallback_from" not in out, "fallback_from 只放 meta 一处"
    assert out["meta"]["readback_probe"]["ok"] is True


@pytest.mark.parametrize("mode", ["viewport", "current", "camera"])
def test_broken_readback_falls_back_in_all_three_modes(harness, tmp_path, mode):
    view, order, seen = harness
    out = _run(view, _spec(mode), tmp_path, probe=BROKEN)
    assert order == ["render"], "读回失真必须直接走 render.opengl（不再先画一张花屏）"
    assert out["ok"] is True
    assert out["mode"] == "render"
    # 产物必须真的来自 render 分支：8×8 纯红 marker（视口分支给的是 64×36 的另一个图）
    png = pathlib.Path(out["path"]).read_bytes()
    assert _decode_png(png) == ((8, 8), (255, 0, 0, 255))
    assert out["bytes"] == len(png) == seen["render_png_bytes"]
    assert out["meta"]["method"] == "render.opengl"
    # 降级原因与证据都在 meta 里，且只有这一份
    assert out["meta"]["fallback_from"].startswith("readback_probe:channel_collapse")
    assert "三通道相同" in out["meta"]["fallback_from"]
    assert out["meta"]["readback_probe"]["ok"] is False
    assert out["meta"]["readback_probe"]["code"] == "channel_collapse"
    assert "fallback_from" not in out
    assert out["verdict"] == "degraded"
    assert out["verdict_reason"] == out["meta"]["fallback_from"]


def test_current_mode_fallback_keeps_the_framing(harness, tmp_path):
    # current 模式没有 from/look_at：兜底必须从 vm/pm 反解，否则 render.opengl 会用默认机位
    view, order, seen = harness
    out = _run(view, _spec("current"), tmp_path, probe=BROKEN)
    assert order == ["render"]
    spec = seen["render_spec"]
    want = view.camera_from_matrices(seen["vm"], seen["pm"], W, H)
    assert spec["from"] == pytest.approx(want["from"], abs=1e-9)
    assert spec["look_at"] == pytest.approx(want["look_at"], abs=1e-9)
    assert spec["lens"] == pytest.approx(want["lens"], abs=1e-9)
    # 再与独立重算 vm/pm 的输入对拍：机位回到原 eye、镜头回到原 lens、视线指向原 target
    assert spec["from"] == pytest.approx(list(EYE), abs=1e-5)
    assert spec["lens"] == pytest.approx(LENS, abs=1e-5)
    aim = _norm([spec["look_at"][i] - spec["from"][i] for i in range(3)])
    want_aim = _norm([TARGET[i] - EYE[i] for i in range(3)])
    assert aim == pytest.approx(want_aim, abs=1e-5)
    assert out["meta"]["framing_inverse"] == "ok"


@pytest.mark.parametrize("mode", ["current", "camera"])
def test_missing_matrices_fail_closed(harness, tmp_path, monkeypatch, mode):
    # 拿不到可信机位时不许拿 spec 默认机位（7,-7,5）冒充：宁可 ok:false
    view, order, _seen = harness

    def boom(*a, **k):
        raise RuntimeError("没有找到 VIEW_3D 区域")

    monkeypatch.setattr(view, "_find_view3d", boom)
    monkeypatch.setattr(view, "_camera_matrices", boom)
    out = _run(view, _spec(mode), tmp_path, probe=BROKEN)
    assert out["ok"] is False
    assert out["verdict"] == "fail"
    assert out["error"].startswith("framing_unavailable:")
    assert "VIEW_3D" in out["error"]
    assert out["meta"]["framing_inverse"].startswith("skipped:")
    assert out["hint"]
    assert order == [], "不许降级、不许出图"
    assert not pathlib.Path(out.get("path") or (tmp_path / "x.png")).exists()


def test_capture_reports_a_hard_error_without_switching_cameras(harness, tmp_path, monkeypatch):
    # 语义错误（PANO / 没有相机）不许被"兜底"成另一个机位
    view, order, _seen = harness

    def boom(s, scene, cam):
        raise RuntimeError("unsupported: 全景相机（PANO）不支持")

    monkeypatch.setattr(view, "_camera_matrices", boom)
    out = _run(view, _spec("camera"), tmp_path, probe=BROKEN)
    assert order == []
    assert out["ok"] is False
    assert out["verdict"] == "fail"
    assert "unsupported" in out["error"] and "PANO" in out["error"]


def test_capture_falls_back_when_the_offscreen_draw_raises(harness, tmp_path, monkeypatch):
    # 老行为要保住：绘制抛异常时 viewport 模式照样降级（spec 驱动，用 spec 机位合理）
    view, order, _seen = harness

    def boom(*a, **k):
        order.append("viewport")
        raise RuntimeError("没有找到 VIEW_3D 区域")

    monkeypatch.setattr(view, "_capture_viewport", boom)
    out = _run(view, _spec("viewport"), tmp_path, probe=HEALTHY)
    assert order == ["viewport", "render"]
    assert out["ok"] is True
    assert out["verdict"] == "degraded"
    assert out["meta"]["fallback_from"].startswith("viewport_error:")
    assert "VIEW_3D" in out["meta"]["fallback_from"]


def test_render_mode_does_not_run_probe(harness, tmp_path, monkeypatch):
    # mode=render 本身是兜底终点：再探一次纯属浪费（探针只在离屏模式跑）
    view, order, _seen = harness
    calls = []

    def spy(*a, **k):
        calls.append(1)
        return dict(HEALTHY)

    monkeypatch.setattr(view, "readback_probe", spy)
    out = _run(view, _spec("render"), tmp_path)
    assert order == ["render"]
    assert calls == [], "mode=render 不该跑探针"
    assert "readback_probe" not in out["meta"]
    assert out["ok"] is True and out["verdict"] == "pass"


def test_fit_receipt_survives_the_fallback(harness, tmp_path, monkeypatch):
    # 真 bug（原来 render 兜底分支把 extra 丢了）：fit 回执必须跟着走
    view, order, _seen = harness
    monkeypatch.setattr(view, "_fit_camera", lambda s: {"objects": ["Cube"], "ortho": True, "ortho_scale": 4.0})
    out = _run(view, _spec("viewport", fit="object"), tmp_path, probe=BROKEN)
    assert order == ["render"]
    assert out["fit"]["ortho"] is True and out["fit"]["objects"] == ["Cube"]


# ---------------------------------------------------------------- selftest：无 GPU 的 CI 入口

def _install_fake_gpu(monkeypatch, view, probe_rgba=(255, 0, 0, 255), frame_rgba=(25, 153, 51, 255)):
    """给 selftest 一个假 gpu：8×8 读回走 probe_rgba，其余尺寸走 frame_rgba。"""

    class _Off:
        def __init__(self, w, h):
            self.w, self.h = int(w), int(h)

        def bind(self):
            class _Ctx:
                def __enter__(self_inner):
                    return self_inner

                def __exit__(self_inner, *exc):
                    return False

            return _Ctx()

        @property
        def texture_color(self):
            rgba = probe_rgba if (self.w, self.h) == (view.PROBE_SIZE, view.PROBE_SIZE) else frame_rgba
            size = self.w * self.h

            class _Tex:
                def read(self_inner):
                    return bytearray(bytes(rgba) * size)

            return _Tex()

        def free(self):
            pass

    gpu = types.ModuleType("gpu")
    gpu.init = lambda: None
    gpu.types = types.SimpleNamespace(GPUOffScreen=_Off)
    gpu.state = types.SimpleNamespace(active_framebuffer_get=lambda: types.SimpleNamespace(clear=lambda **kw: None))
    monkeypatch.setitem(sys.modules, "gpu", gpu)


def _install_fake_scene(monkeypatch, view, tmp_path):
    """selftest 里只有真 Blender 才有的算子：相机、depsgraph、数据块增删。"""
    import mathutils

    monkeypatch.setattr(mathutils.Vector, "to_track_quat", lambda self, *a, **k: self, raising=False)
    monkeypatch.setattr(mathutils.Vector, "to_euler", lambda self, *a, **k: (0.0, 0.0, 0.0), raising=False)
    ident = [[1.0, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
    monkeypatch.setattr(view, "make_view_matrix", lambda *a, **k: [list(r) for r in ident])
    monkeypatch.setattr(view, "make_proj_matrix", lambda *a, **k: [list(r) for r in ident])

    class _Data:
        lens = 50.0
        clip_start = 0.1
        clip_end = 1000.0
        ortho_scale = 1.0
        type = "PERSP"

    class _Cam:
        data = _Data()

        def __init__(self):
            self.location = (6.0, -4.0, 3.5)
            self.rotation_euler = None

        class _MW:
            def inverted(self):
                return [list(r) for r in ident]

        matrix_world = _MW()

        def calc_matrix_camera(self, dg, x=0, y=0):
            return [list(r) for r in ident]

    monkeypatch.setitem(sys.modules, "mathutils", mathutils)
    monkeypatch.setattr(view.bpy.data, "cameras", types.SimpleNamespace(new=lambda name: _Data(), remove=lambda *a, **k: None), raising=False)
    monkeypatch.setattr(view.bpy.data, "objects", types.SimpleNamespace(
        new=lambda name, data: _Cam(), remove=lambda *a, **k: None, get=lambda name: None), raising=False)
    monkeypatch.setattr(view.bpy.context, "evaluated_depsgraph_get", lambda: None, raising=False)
    monkeypatch.setattr(view.bpy.context.scene, "collection",
                        types.SimpleNamespace(objects=types.SimpleNamespace(link=lambda o: None)), raising=False)
    monkeypatch.setattr(view.bpy.context.view_layer, "update", lambda: None, raising=False)
    monkeypatch.setattr(view, "WIN_DEFAULT", str(tmp_path / "selftest.png"))


def test_selftest_runs_without_gpu_and_exposes_the_probe(monkeypatch, view, tmp_path):
    _install_fake_gpu(monkeypatch, view)
    _install_fake_scene(monkeypatch, view, tmp_path)
    out = json.loads(view.selftest())
    assert out["ok"] is True, out
    assert out["readback_ok"] is True
    assert out["readback_probe"]["code"] == "ok"
    assert out["readback_probe"]["cached"] is False, "selftest 必须真跑一次探针"
    assert view.fallback_for("current", out["readback_probe"])["fallback"] is False
    # selftest 不能污染后续取帧路径的缓存
    assert view.readback_cache_get() is None


def test_selftest_reports_a_broken_readback_and_the_fallback_decision(monkeypatch, view, tmp_path):
    _install_fake_gpu(monkeypatch, view, probe_rgba=(128, 128, 128, 255))
    _install_fake_scene(monkeypatch, view, tmp_path)
    out = json.loads(view.selftest())
    assert out["readback_ok"] is False
    # 全同值读回 = blank（灰度塌陷 channel_collapse 另有用例覆盖）
    assert out["readback_probe"]["code"] == "blank"
    for mode in ("viewport", "current", "camera"):
        assert view.fallback_for(mode, out["readback_probe"])["fallback"] is True, mode
    assert view.readback_cache_get() is None
