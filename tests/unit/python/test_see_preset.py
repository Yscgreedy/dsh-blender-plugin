# -*- coding: utf-8 -*-
"""#17 PR3：只读高对比检视预设（inspection）的无痕还原与失败可见。

钉住四件事：
1. 共享快照/应用/还原/回读校验的纯逻辑（GUI 与 worker 共用一份表）；
2. worker `_see` 出图期间确实是高对比预设，出图后逐项还原且 restored.ok=True；
3. 还原失败/应用失败必须进 verdict=degraded + 结构 warning，不许静默；
4. GUI `_capture_viewport` 同样快照/还原用户视口 shading/overlay，并在回执里带 preset 报告。
"""
from __future__ import annotations

import importlib
import importlib.util
import json
import pathlib
import sys
import types

import pytest

from bpy_stub import install as install_bpy_stub

ROOT = pathlib.Path(__file__).resolve().parents[3]
RUNTIME_PY = ROOT / "runtime" / "py"
KIT = RUNTIME_PY / "core" / "kit.py"
PRESET_FILE = RUNTIME_PY / "_shared" / "see_preset.py"
WORKER_FILE = RUNTIME_PY / "core" / "worker.py"


def _load_preset():
    spec = importlib.util.spec_from_file_location("test_see_preset_mod", PRESET_FILE)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _load_worker():
    spec = importlib.util.spec_from_file_location("test_worker_preset_mod", WORKER_FILE)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _Target:
    def __init__(self, **kw):
        self.__dict__.update(kw)


def test_shared_preset_snapshot_apply_restore_verify():
    p = _load_preset()
    table = p.preset_table("INSPECTION", "viewport")
    assert table["shading"]["light"] == "STUDIO"
    assert table["shading"]["color_type"] == "SINGLE"
    assert table["shading"]["show_cavity"] is True
    assert table["overlay"]["show_wireframes"] is True
    with pytest.raises(ValueError):
        p.preset_table("cute", "viewport")

    shading = _Target(
        type="WIREFRAME",
        light="FLAT",
        color_type="MATERIAL",
        single_color=(0.1, 0.2, 0.3),
        show_cavity=False,
        cavity_type="WORLD",
        show_shadows=True,
        show_object_outline=False,
        object_outline_color=(0.1, 0.1, 0.1),
        show_specular_highlight=True,
    )
    overlay = _Target(show_overlays=False, show_wireframes=False)
    targets = {"shading": shading, "overlay": overlay}
    state = p.begin_preset("inspection", "viewport", targets)
    applied = p.apply_preset(state, targets)
    assert applied["errors"] == []
    assert shading.type == "SOLID" and shading.light == "STUDIO"
    assert shading.color_type == "SINGLE" and shading.show_cavity is True
    assert shading.cavity_type == "BOTH" and shading.show_object_outline is True
    assert overlay.show_overlays is True and overlay.show_wireframes is True

    restored = p.restore_preset(state, targets)
    verified = p.verify_preset(state, targets)
    report = p.preset_report(state, applied, restored, verified)
    assert restored["errors"] == []
    assert verified == {"ok": True, "checked": verified["checked"], "mismatches": []}
    assert verified["checked"] >= 11
    assert report["ok"] is True and report["restored"]["ok"] is True
    assert shading.light == "FLAT" and shading.color_type == "MATERIAL"
    assert tuple(shading.single_color) == (0.1, 0.2, 0.3)
    assert overlay.show_wireframes is False and overlay.show_overlays is False


def test_shared_verify_reports_a_mismatch():
    p = _load_preset()
    shading = _Target(light="FLAT", color_type="MATERIAL", single_color=(0.1, 0.2, 0.3),
                      show_cavity=False, cavity_type="WORLD", show_shadows=True,
                      show_object_outline=False, object_outline_color=(0.1, 0.1, 0.1),
                      show_specular_highlight=True, type="WIREFRAME")
    targets = {"shading": shading}
    state = p.begin_preset("inspection", "scene", targets)
    p.apply_preset(state, targets)
    p.restore_preset(state, targets)
    shading.light = "STUDIO"  # 模拟还原后被污染 / 还原失败
    verified = p.verify_preset(state, targets)
    assert verified["ok"] is False
    assert any(m["attr"] == "shading.light" for m in verified["mismatches"])


class _StubbornLight:
    """light 只接受 STUDIO（拒绝还原成原值 FLAT），用来模拟还原失败。"""

    def __init__(self):
        self._light = "FLAT"
        self.type = "WIREFRAME"
        self.color_type = "MATERIAL"
        self.single_color = (0.1, 0.2, 0.3)
        self.show_cavity = False
        self.cavity_type = "WORLD"
        self.show_shadows = True
        self.show_object_outline = False
        self.object_outline_color = (0.1, 0.1, 0.1)
        self.show_specular_highlight = True

    @property
    def light(self):
        return self._light

    @light.setter
    def light(self, value):
        if value == "FLAT":
            raise RuntimeError("restore refused")
        self._light = value


class _RejectCavity:
    """show_cavity 永远拒绝写入，用来模拟预设应用失败。"""

    def __init__(self):
        self.type = "WIREFRAME"
        self.light = "FLAT"
        self.color_type = "MATERIAL"
        self.single_color = (0.1, 0.2, 0.3)
        self._cavity = False
        self.cavity_type = "WORLD"
        self.show_shadows = True
        self.show_object_outline = False
        self.object_outline_color = (0.1, 0.1, 0.1)
        self.show_specular_highlight = True

    @property
    def show_cavity(self):
        return self._cavity

    @show_cavity.setter
    def show_cavity(self, value):
        raise TypeError("cavity locked")


def _worker_scene(shading):
    display = types.SimpleNamespace(shading=shading, render_aa="8")
    render = types.SimpleNamespace(
        engine="CYCLES",
        resolution_x=1920,
        resolution_y=1080,
        resolution_percentage=100,
        filepath="",
        image_settings=types.SimpleNamespace(file_format="PNG", color_mode="RGBA"),
        film_transparent=False,
    )
    cam = types.SimpleNamespace(name="SceneCam", data=types.SimpleNamespace(users=1))
    return types.SimpleNamespace(render=render, display=display, camera=cam, frame_current=1)


def _fake_bpy(scene, render_writer=None):
    def _no_new(name, *args, **kwargs):
        raise AssertionError("camera 视角不该创建临时相机：%r" % name)

    data_objects = types.SimpleNamespace(
        new=_no_new,
        get=lambda name: None,
        remove=lambda *a, **k: None,
    )
    ops = types.SimpleNamespace(
        render=types.SimpleNamespace(render=render_writer or (lambda **k: None))
    )
    return types.SimpleNamespace(
        context=types.SimpleNamespace(
            scene=scene, view_layer=types.SimpleNamespace(update=lambda: None)
        ),
        data=types.SimpleNamespace(
            objects=data_objects, cameras=types.SimpleNamespace(remove=lambda c: None)
        ),
        ops=ops,
    )


def _run_worker_see(monkeypatch, tmp_path, shading):
    w = _load_worker()
    sc = _worker_scene(shading)
    seen = {}

    def render_writer(**kwargs):
        sh = sc.display.shading
        seen["during"] = {
            "type": getattr(sh, "type", None),
            "light": getattr(sh, "light", None),
            "color_type": getattr(sh, "color_type", None),
            "show_cavity": getattr(sh, "show_cavity", None),
            "cavity_type": getattr(sh, "cavity_type", None),
            "show_object_outline": getattr(sh, "show_object_outline", None),
        }
        with open(sc.render.filepath, "wb") as f:
            f.write(b"PNGDATA")

    fake_bpy = _fake_bpy(sc, render_writer=render_writer)
    monkeypatch.setitem(sys.modules, "bpy", fake_bpy)
    monkeypatch.setattr(w, "_frame_dir", lambda: str(tmp_path))
    monkeypatch.setattr(w, "_see_coverage", lambda *a, **k: None)
    out = w._see({"viewpoint": "camera", "width": 640, "preset": "inspection"})
    return w, sc, out, seen


def test_worker_see_preset_is_applied_and_restored_cleanly(monkeypatch, tmp_path):
    shading = _Target(
        type="WIREFRAME", light="FLAT", color_type="MATERIAL",
        single_color=(0.1, 0.2, 0.3), show_cavity=False, cavity_type="WORLD",
        show_shadows=True, show_object_outline=False,
        object_outline_color=(0.1, 0.1, 0.1), show_specular_highlight=True,
    )
    _w, sc, out, seen = _run_worker_see(monkeypatch, tmp_path, shading)
    assert out["ok"] is True
    assert seen["during"]["type"] == "SOLID"
    assert seen["during"]["light"] == "STUDIO"
    assert seen["during"]["color_type"] == "SINGLE"
    assert seen["during"]["show_cavity"] is True
    assert seen["during"]["cavity_type"] == "BOTH"
    assert seen["during"]["show_object_outline"] is True
    preset = out["preset"]
    assert preset["name"] == "inspection" and preset["scope"] == "scene"
    assert preset["ok"] is True and preset["restored"]["ok"] is True
    assert preset["apply_errors"] == [] and preset["restore_errors"] == []
    assert "shading.show_cavity" in preset["applied"]
    assert out["verdict"] == "pass" and "warning" not in out
    # 无痕还原：原值逐项回来（包括 preset 才碰的字段）
    sh = sc.display.shading
    assert sh.type == "WIREFRAME" and sh.light == "FLAT"
    assert sh.color_type == "MATERIAL" and tuple(sh.single_color) == (0.1, 0.2, 0.3)
    assert sh.show_cavity is False and sh.cavity_type == "WORLD"
    assert sh.show_shadows is True and sh.show_object_outline is False
    assert tuple(sh.object_outline_color) == (0.1, 0.1, 0.1)
    assert sh.show_specular_highlight is True


def test_worker_see_preset_restore_failure_is_degraded_and_visible(monkeypatch, tmp_path):
    _w, sc, out, _seen = _run_worker_see(monkeypatch, tmp_path, _StubbornLight())
    assert out["ok"] is True
    assert out["verdict"] == "degraded"
    assert out["warning"]["code"] == "preset_restore_failed"
    assert out["preset"]["ok"] is False
    assert out["preset"]["restored"]["ok"] is False
    assert any(m["attr"] == "shading.light" for m in out["preset"]["restored"]["mismatches"])
    # 这是模拟被阻塞的假对象，值确实留在 STUDIO —— 所以必须显式降级而不是回 pass
    assert sc.display.shading.light == "STUDIO"


def test_worker_see_preset_apply_failure_is_degraded_and_visible(monkeypatch, tmp_path):
    _w, _sc, out, _seen = _run_worker_see(monkeypatch, tmp_path, _RejectCavity())
    assert out["ok"] is True
    assert out["verdict"] == "degraded"
    assert out["warning"]["code"] == "preset_apply_failed"
    assert out["preset"]["ok"] is False
    assert any(e["attr"] == "shading.show_cavity" for e in out["preset"]["apply_errors"])


# ---------------------------------------------------------------- GUI view_impl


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


def _fake_space(shading, overlay):
    return types.SimpleNamespace(shading=shading, overlay=overlay)


def _gui_targets():
    shading = _Target(
        type="WIREFRAME", light="FLAT", color_type="MATERIAL",
        single_color=(0.1, 0.2, 0.3), show_cavity=False, cavity_type="WORLD",
        show_shadows=True, show_object_outline=False,
        object_outline_color=(0.1, 0.1, 0.1), show_specular_highlight=True,
    )
    overlay = _Target(show_overlays=False, show_wireframes=False)
    return shading, overlay


def test_gui_capture_viewport_preset_restores_and_verifies(view, monkeypatch):
    shading, overlay = _gui_targets()
    space = _fake_space(shading, overlay)
    reg = types.SimpleNamespace(x=0, y=0, width=64, height=36)
    area = types.SimpleNamespace(x=0, y=0, width=64, height=36)
    win = types.SimpleNamespace(scene=view.bpy.context.scene, view_layer=view.bpy.context.view_layer)
    seen = {}

    class FakeOff:
        def draw_view3d(self, *a, **k):
            seen["during"] = {
                "type": shading.type, "light": shading.light,
                "color_type": shading.color_type, "show_cavity": shading.show_cavity,
                "show_object_outline": shading.show_object_outline,
                "wire": overlay.show_wireframes,
            }

    def fake_read(w, h, clear, draw):
        draw(FakeOff())
        return bytes((10, 20, 30, 255)) * (w * h)

    fake_gpu = types.ModuleType("gpu")
    fake_gpu.init = lambda: None
    monkeypatch.setitem(sys.modules, "gpu", fake_gpu)
    monkeypatch.setattr(view, "_find_view3d", lambda area_index=None: (win, area, reg, space))
    monkeypatch.setattr(view, "_offscreen_read", fake_read)

    s = view._spec({"from": [4, -4, 3], "look_at": [0, 0, 1], "width": 64, "height": 36,
                    "preset": "inspection"})
    rgba, meta = view._capture_viewport(s, vm=object(), pm=object(), width=64, height=36)
    assert len(rgba) == 64 * 36 * 4
    assert seen["during"] == {
        "type": "SOLID", "light": "STUDIO", "color_type": "SINGLE",
        "show_cavity": True, "show_object_outline": True, "wire": True,
    }
    report = meta["preset"]
    assert report["name"] == "inspection" and report["scope"] == "viewport"
    assert report["ok"] is True and report["restored"]["ok"] is True
    assert "overlay.show_wireframes" in report["applied"]
    assert report["restored"]["checked"] >= 11
    # 用户视口状态逐项还原
    assert shading.type == "WIREFRAME" and shading.light == "FLAT"
    assert shading.color_type == "MATERIAL" and tuple(shading.single_color) == (0.1, 0.2, 0.3)
    assert shading.show_cavity is False and shading.show_shadows is True
    assert overlay.show_overlays is False and overlay.show_wireframes is False


def test_gui_capture_viewport_preset_restore_failure_is_reported(view, monkeypatch):
    shading = _StubbornLight()
    overlay = _Target(show_overlays=False, show_wireframes=False)
    space = _fake_space(shading, overlay)
    reg = types.SimpleNamespace(x=0, y=0, width=64, height=36)
    area = types.SimpleNamespace(x=0, y=0, width=64, height=36)
    win = types.SimpleNamespace(scene=view.bpy.context.scene, view_layer=view.bpy.context.view_layer)
    fake_gpu = types.ModuleType("gpu")
    fake_gpu.init = lambda: None
    monkeypatch.setitem(sys.modules, "gpu", fake_gpu)
    monkeypatch.setattr(view, "_find_view3d", lambda area_index=None: (win, area, reg, space))
    monkeypatch.setattr(view, "_offscreen_read", lambda w, h, clear, draw: bytes((1, 2, 3, 255)) * (w * h))
    s = view._spec({"from": [4, -4, 3], "look_at": [0, 0, 1], "width": 64, "height": 36,
                    "preset": "inspection"})
    _rgba, meta = view._capture_viewport(s, vm=object(), pm=object(), width=64, height=36)
    report = meta["preset"]
    assert report["ok"] is False
    assert report["restored"]["ok"] is False
    assert any(m["attr"] == "shading.light" for m in report["restored"]["mismatches"])


def test_gui_receipt_degrades_and_warns_on_preset_restore_failure(view, monkeypatch, tmp_path):
    s = view._spec({"from": [4, -4, 3], "look_at": [0, 0, 1], "width": 64, "height": 36,
                    "preset": "inspection", "path": str(tmp_path / "preset.png")})
    bad = {"name": "inspection", "scope": "viewport", "ok": False,
           "applied": ["shading.light"], "apply_errors": [], "restore_errors": [],
           "restored": {"ok": False, "checked": 11,
                        "mismatches": [{"attr": "shading.light", "expected": "FLAT", "got": "STUDIO"}]}}
    ident = [[1.0, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
    monkeypatch.setattr(view, "_scene_bbox", lambda: None)
    w, h = 64, 36
    rgba = bytes((255, 0, 0, 255)) * (w * h // 2) + bytes((0, 255, 0, 255)) * (w * h // 2)
    out = json.loads(view._offscreen_receipt(s, "viewport", rgba, ident, ident,
                                            {"preset": bad}, {}, 0))
    assert out["verdict"] == "degraded"
    assert out["preset"]["restored"]["ok"] is False
    assert out["preset_warning"]["code"] == "preset_restore_failed"
    assert out["warning"]["code"] == "preset_restore_failed"


def test_gui_capture_viewport_material_shading_uses_valid_type_and_restores(view, monkeypatch):
    """现场：Blender 5.3 的 shading.type 只有 WIREFRAME/SOLID/RENDERED —— MATERIAL 不是 type 枚举值。

    material 模式必须落到 type=SOLID + color_type=MATERIAL，否则 setter 抛 TypeError → 回执 degraded。
    """
    shading = _Target(type="WIREFRAME", color_type="SINGLE", light="STUDIO")
    overlay = _Target(show_overlays=False, show_wireframes=False)
    reg = types.SimpleNamespace(x=0, y=0, width=64, height=36)
    area = types.SimpleNamespace(x=0, y=0, width=64, height=36)
    win = types.SimpleNamespace(scene=view.bpy.context.scene, view_layer=view.bpy.context.view_layer)
    seen = {}

    class StrictShading:
        _TYPES = ("WIREFRAME", "SOLID", "RENDERED")
        def __init__(self, base):
            object.__setattr__(self, "_base", base)
        def __getattr__(self, name):
            return getattr(self._base, name)
        def __setattr__(self, name, value):
            if name == "_base":
                object.__setattr__(self, name, value)
                return
            if name == "type" and value not in self._TYPES:
                raise TypeError("enum %r not found in %r" % (value, self._TYPES))
            setattr(self._base, name, value)

    strict = StrictShading(shading)
    space = _fake_space(strict, overlay)

    class FakeOff:
        def draw_view3d(self, *a, **k):
            seen["during"] = (strict.type, strict.color_type)

    def fake_read(w, h, clear, draw):
        draw(FakeOff())
        return bytes((10, 20, 30, 255)) * (w * h)

    fake_gpu = types.ModuleType("gpu")
    fake_gpu.init = lambda: None
    monkeypatch.setitem(sys.modules, "gpu", fake_gpu)
    monkeypatch.setattr(view, "_find_view3d", lambda area_index=None: (win, area, reg, space))
    monkeypatch.setattr(view, "_offscreen_read", fake_read)
    s = view._spec({"from": [4, -4, 3], "look_at": [0, 0, 1], "width": 64, "height": 36,
                    "shading": "material"})
    rgba, _meta = view._capture_viewport(s, vm=object(), pm=object(), width=64, height=36)
    assert len(rgba) == 64 * 36 * 4
    assert seen["during"] == ("SOLID", "MATERIAL")
    # 出图后把 type/color_type 都还原（MATERIAL 路径改了 color_type）
    assert shading.type == "WIREFRAME"
    assert shading.color_type == "SINGLE"


