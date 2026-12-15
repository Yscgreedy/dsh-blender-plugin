# -*- coding: utf-8 -*-
"""blockout 单件隔离拍图接装置（issue #35 PR2b）。

现场：为了拍"只这几件"的图，geometry/present 一直在直改**主视图层的** hide_render —— 同进程
另一个子代理在这期间渲整机就拍到缺件（234 张假证据里的一类）。本文件钉住接线后的四条口径
（全部无 Blender：装置本身不 import bpy，scene/window/对象都是 fake）：

1. 调用前后主层签名逐项不变（集合 exclude 一个都不动；对象级残余退出必还原）；
2. 出图中途抛异常，finally 里 release() 仍然还原并删临时层（不留 _dsh_ro_capture）；
3. 连续两次调用不残留临时层，也不换名字堆积；
4. 装置不可用（视图 API 没注入 / iso_begin 抛错 / 装不上）时退回对象级旧路径，原值还原，
   且回执里写清走了哪条路（不静默）。

真机语义（多视图层只渲一张 PNG、Blender 真报告 exclude 回读）属未覆盖项，见 PR 回传。
"""
from __future__ import annotations

import contextlib
import importlib.util
import json
import pathlib
import sys
import types

import pytest

from bpy_stub import install as install_bpy_stub

ROOT = pathlib.Path(__file__).resolve().parents[3]
PY_DIR = ROOT / "runtime" / "py"
ISO_FILE = PY_DIR / "render" / "view_impl" / "isolation.py"
ISO_PREFIX = "_dsh_ro_capture"


# ---------------------------------------------------------------- 装填

@contextlib.contextmanager
def _clean_modules(prefixes):
    saved = {}
    for name in list(sys.modules):
        if any(name == p or name.startswith(p + ".") for p in prefixes):
            saved[name] = sys.modules.pop(name)
    try:
        yield
    finally:
        for name in list(sys.modules):
            if any(name == p or name.startswith(p + ".") for p in prefixes):
                del sys.modules[name]
        sys.modules.update(saved)


def _load_isolation():
    """按文件加载装置（与 metrics.py 同一条路：不依赖包上下文）。"""
    spec = importlib.util.spec_from_file_location("dsh_view_isolation_under_blockout", ISO_FILE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------- fake bpy（只做接线用到的语义）

class FakeObject:
    def __init__(self, name, hide_render=False, type_="MESH"):
        self.name = name
        self.hide_render = hide_render
        self.hide_viewport = False
        self.type = type_


class FakeCollection:
    def __init__(self, name):
        self.name = name
        self.objects = []
        self.children = []


class FakeLayerCollection:
    def __init__(self, collection):
        self.collection = collection
        self.name = collection.name          # 路径 = 沿 children 的 name 拼（装置按它排集合）
        self.children = [FakeLayerCollection(child) for child in collection.children]
        self.exclude = False
        self.hide_viewport = False


class FakeViewLayer:
    def __init__(self, name, scene):
        self.name = name
        self.use = True
        self.layer_collection = FakeLayerCollection(scene.collection)
        self.objects = scene.objects

    def update(self):
        return None


class FakeObjectList(list):
    def get(self, name, default=None):
        for ob in self:
            if getattr(ob, "name", None) == name:
                return ob
        return default


class FakeViewLayers:
    def __init__(self, scene):
        self._scene = scene
        self._layers = []
        self._active = None
        self.fail_remove = False

    def __iter__(self):
        return iter(list(self._layers))

    def __len__(self):
        return len(self._layers)

    def __getitem__(self, index):
        return self._layers[index]

    @property
    def names(self):
        return [layer.name for layer in self._layers]

    @property
    def active(self):
        return self._active if self._active is not None else (self._layers[0] if self._layers else None)

    @active.setter
    def active(self, layer):
        if layer not in self._layers:
            raise ValueError("layer not in scene")
        self._active = layer

    def new(self, name):
        if name in self.names:
            raise ValueError("view layer %r already exists" % name)
        layer = FakeViewLayer(name, self._scene)
        self._layers.append(layer)
        return layer

    def remove(self, layer):
        if self.fail_remove:
            raise RuntimeError("remove refused (fake)")
        if layer not in self._layers:
            raise ValueError("layer not in scene")
        self._layers.remove(layer)
        if self._active is layer:
            self._active = None


class FakeScene:
    def __init__(self):
        self.name = "Scene"
        self.collection = FakeCollection("Scene")
        self.objects = FakeObjectList()
        self.view_layers = FakeViewLayers(self)


def make_scene():
    """主集合 Root ｜ Parts: Box + Lid ｜ LightRig: Key —— 白模 + 灯分集合的典型现场。"""
    scene = FakeScene()
    parts = FakeCollection("Parts")
    lights = FakeCollection("LightRig")
    scene.collection.children = [parts, lights]
    root_ob = FakeObject("Root")
    box = FakeObject("Box")
    lid = FakeObject("Lid")
    key = FakeObject("Key", type_="LIGHT")
    for ob in (root_ob, box, lid, key):
        scene.objects.append(ob)
    scene.collection.objects = FakeObjectList([root_ob])
    parts.objects = FakeObjectList([box, lid])
    lights.objects = FakeObjectList([key])
    scene.view_layers.new("ViewLayer")
    scene.view_layers.active = scene.view_layers[0]
    return scene, {"root": root_ob, "box": box, "lid": lid, "key": key}


def _iso_layers(scene):
    return [layer.name for layer in scene.view_layers if layer.name.startswith(ISO_PREFIX)]


def _main_sig(iso, scene):
    return iso.iso_signature(scene.view_layers[0], scene.objects)


# ---------------------------------------------------------------- 装填 fixture

@pytest.fixture()
def world():
    """装一套假 Blender（bpy/mathutils/bmesh + 内核 + 装置）并导入 blockout_impl。"""
    with _clean_modules(("bpy", "mathutils", "bmesh", "dsh_rt_kernel", "dsh_kernel_boot",
                         "kernel_boot", "runtime.py.geometry")):
        for entry in (str(ROOT), str(PY_DIR), str(PY_DIR / "core")):
            if entry not in sys.path:
                sys.path.insert(0, entry)
        bpy = install_bpy_stub()
        sys.modules.setdefault("bmesh", types.ModuleType("bmesh"))
        import kernel_boot

        sys.modules["dsh_kernel_boot"] = kernel_boot
        kernel = types.ModuleType("dsh_rt_kernel")
        sys.modules["dsh_rt_kernel"] = kernel
        iso = _load_isolation()
        ports = {}

        def register_port(name, fn, version=1):
            ports[str(name)] = {"fn": fn, "version": int(version)}
            return fn

        def port_available(name):
            entry = ports.get(str(name))
            return bool(isinstance(entry, dict) and callable(entry.get("fn")))

        def call_port(name, payload=None, default=None):
            entry = ports.get(str(name))
            if not isinstance(entry, dict) or not callable(entry.get("fn")):
                if default is not None:
                    return default
                raise LookupError("端口未注册: %s" % name)
            return entry["fn"](payload)

        def view_isolation_port(payload):
            op = payload.get("op")
            if op == "open":
                return iso.iso_open(keep=payload.get("keep"), tag=payload.get("tag", ""),
                                    key=payload.get("key"), scene=payload.get("scene"))
            if op == "close":
                return iso.iso_close(payload.get("key"))
            if op == "status":
                return iso.iso_status()
            return {"ok": False, "verdict": "fail", "error": "unknown op"}

        kit = types.SimpleNamespace(
            j=lambda o: json.dumps(o, ensure_ascii=False),
            register=lambda *args, **kwargs: None,
            register_port=register_port,
            port_available=port_available,
            call_port=call_port,
            api_name=lambda key: "dsh_%s_api" % key,
            api=lambda name: getattr(kernel, str(name), None),
        )
        kernel.dsh_kit = kit
        register_port("view_isolation", view_isolation_port, 1)
        from runtime.py.geometry.blockout_impl import common, geometry, present, api

        scene, objs = make_scene()
        bpy.context.scene = scene
        bpy.data.objects.update(dict((ob.name, ob) for ob in scene.objects))
        yield types.SimpleNamespace(bpy=bpy, kernel=kernel, kit=kit, iso=iso, common=common,
                                    geometry=geometry, present=present, api=api,
                                    scene=scene, objs=objs)


# ---------------------------------------------------------------- 装置路径

def test_device_path_keeps_the_main_layer_untouched(world):
    iso, scene, objs = world.iso, world.scene, world.objs
    before = _main_sig(iso, scene)
    handle = world.common._CaptureIsolation(scene, [objs["box"]], tag="blockout")
    try:
        assert handle.record["used"] is True, "装置在场时必须走临时视图层，不许退回对象级"
        during = _main_sig(iso, scene)
        collections = [key for key in during if key.startswith("collection:")]
        assert [during[key] for key in collections] == [before[key] for key in collections], \
            "主层集合 exclude 一个字段都不许被隔离动作改到"
        assert [layer.name for layer in scene.view_layers if layer.use] == [ISO_PREFIX], \
            "出图期间只有临时层参与渲染（一次渲一张）"
        assert objs["lid"].hide_render is True and objs["root"].hide_render is True, \
            "同集合/主集合上的非保留对象只能对象级隐藏（Blender 没有按层藏单对象的渲染开关）"
        assert objs["box"].hide_render is False
    finally:
        record = handle.release()
    assert record["device"]["verdict"] == "pass", record["device"]
    assert record["device"]["excluded_collections"] == ["LightRig"]
    assert record["fallback"] is None
    assert record["device"]["main_view_layer_untouched"] is True
    assert _main_sig(iso, scene) == before, "退出后主层与调用前逐项相等"
    assert _iso_layers(scene) == []
    warnings = world.common._iso_warnings(record)
    assert any("全局 hide_render" in line and "Lid" in line and "Root" in line
               for line in warnings), warnings


def test_exception_path_still_cleans_up(world):
    iso, scene, objs = world.iso, world.scene, world.objs
    before = _main_sig(iso, scene)
    record = {}
    with pytest.raises(RuntimeError, match="渲染中途炸了"):
        handle = world.common._CaptureIsolation(scene, [objs["box"]], tag="blockout")
        try:
            raise RuntimeError("渲染中途炸了")
        finally:
            record.update(handle.release())
    assert record["device"]["verdict"] == "pass", record["device"]
    assert record["device"]["restore"]["layer_removed"] is True
    assert _iso_layers(scene) == []
    assert _main_sig(iso, scene) == before
    assert objs["lid"].hide_render is False and objs["root"].hide_render is False


def test_two_captures_leave_no_capture_layer(world):
    iso, scene, objs = world.iso, world.scene, world.objs
    names = []
    for _ in range(2):
        handle = world.common._CaptureIsolation(scene, [objs["box"]], tag="blockout")
        names.append(handle.state["layer_name"])
        assert _iso_layers(scene) == [ISO_PREFIX], "每次只有一个临时层（同名不堆积）"
        record = handle.release()
        assert record["device"]["verdict"] == "pass", record["device"]
        assert _iso_layers(scene) == []
    assert names == [ISO_PREFIX, ISO_PREFIX], "下一次仍用规范名（不留 _2/_3）"


# ---------------------------------------------------------------- 退回旧路径

def test_fallback_when_the_view_api_is_missing(world):
    iso, kernel, scene, objs = world.iso, world.kernel, world.scene, world.objs
    world.kit.port_available = lambda name: False
    before = _main_sig(iso, scene)
    handle = world.common._CaptureIsolation(scene, [objs["box"]], tag="blockout")
    try:
        assert handle.record["used"] is False
        assert handle.record["device"] is None
        assert objs["lid"].hide_render is True and objs["root"].hide_render is True, \
            "装置不在时必须走旧路径（对象级 hide_render）"
        assert objs["key"].hide_render is False, \
            "旧路径只藏 _RENDERABLE_TYPES（灯不在里面，workbench 也不吃场景灯）—— 与接线前一致"
        assert _iso_layers(scene) == [], "旧路径不许建临时层"
    finally:
        record = handle.release()
    assert record["fallback"]["ok"] is True
    assert record["fallback"]["count"] == 2, "Root + Lid（灯不在 _RENDERABLE_TYPES 里）"
    assert record["fallback"]["failed"] == []
    assert _main_sig(iso, scene) == before
    warnings = world.common._iso_warnings(record)
    assert any("退回对象级" in line for line in warnings), warnings


def test_fallback_when_iso_begin_raises(world):
    iso, kernel, scene, objs = world.iso, world.kernel, world.scene, world.objs

    def boom(*args, **kwargs):
        raise RuntimeError("iso_begin 炸了")

    def broken_port(payload):
        if payload.get("op") == "open":
            boom()
        if payload.get("op") == "close":
            return iso.iso_close(payload.get("key"))
        return {"ok": False, "verdict": "fail", "error": "unknown op"}

    world.kit.port_available = lambda name: True
    world.kit.call_port = lambda name, payload=None, default=None: (
        broken_port(payload) if name == "view_isolation" else default
    )
    handle = world.common._CaptureIsolation(scene, [objs["box"]], tag="blockout")
    record = handle.release()
    assert record["used"] is False
    assert "iso_begin 炸了" in record["error"]
    assert record["fallback"]["ok"] is True
    assert objs["lid"].hide_render is False
    assert _iso_layers(scene) == []


def test_device_that_cannot_install_reports_fail_then_falls_back(world):
    """装不上（比如没有 scene.view_layers）= fail 回执 + 退回旧路径，绝不静默当成 pass。"""
    iso, scene, objs = world.iso, world.scene, world.objs
    bare = types.SimpleNamespace(collection=scene.collection, objects=scene.objects)
    handle = world.common._CaptureIsolation(bare, [objs["box"]], tag="blockout")
    record = handle.release()
    assert record["used"] is False
    assert record["device"]["verdict"] == "fail", record["device"]
    assert "view_layers" in " ".join(record["device"]["errors"])
    assert record["fallback"]["ok"] is True and record["fallback"]["count"] == 2
    assert objs["lid"].hide_render is False, "退回路径也必须原值还原"


# ---------------------------------------------------------------- 接线：geometry/present 的点位

def _render_settings():
    return types.SimpleNamespace(
        engine="BLENDER_EEVEE", filepath="", resolution_x=64, resolution_y=64,
        resolution_percentage=100, film_transparent=False,
        image_settings=types.SimpleNamespace(file_format="PNG", color_mode="RGBA"),
    )


def test_render_views_isolates_on_the_temp_layer(world, tmp_path, monkeypatch):
    """geometry._render_views 的"藏别人"改走装置：出图时主层集合零改动，退出还原。"""
    iso, scene, objs, geometry = world.iso, world.scene, world.objs, world.geometry
    scene.render = _render_settings()
    scene.display = types.SimpleNamespace(render_aa="8", shading=types.SimpleNamespace())
    scene.camera = None
    before = _main_sig(iso, scene)
    seen = {}

    def fake_render_internal(targets, views, res, outdir, tag, opt):
        seen["used"] = [layer.name for layer in scene.view_layers if layer.use]
        during = _main_sig(iso, scene)
        keys = [key for key in during if key.startswith("collection:")]
        seen["collections_same"] = [during[key] for key in keys] == [before[key] for key in keys]
        seen["lid_hidden"] = objs["lid"].hide_render
        return [{"name": "front", "path": str(tmp_path / "t_front.png"), "ms": 1}]

    monkeypatch.setattr(geometry, "_render_internal", fake_render_internal)
    opt = {"outdir": str(tmp_path), "via": "internal", "views": [{"name": "front"}],
           "res": [64, 64], "tag": "t", "margin": 1.1, "lens": 50.0, "sheet_cols": 0}

    out = geometry._render_views([objs["box"]], opt, "t")

    assert out["ok"] is True
    assert seen["used"] == [ISO_PREFIX], "出图时只有临时层参与渲染"
    assert seen["collections_same"] is True, "出图期间主层集合可见性逐项不变"
    assert seen["lid_hidden"] is True
    isolation = out["isolation"]
    assert isolation["used"] is True
    assert isolation["device"]["verdict"] == "pass", isolation["device"]
    assert any("全局 hide_render" in line and "Lid" in line and "Root" in line
               for line in out["warnings"]), out["warnings"]
    assert _main_sig(iso, scene) == before, "退出后主层与调用前逐项相等"
    assert objs["lid"].hide_render is False
    assert _iso_layers(scene) == []


def test_render_views_falls_back_and_says_so(world, tmp_path, monkeypatch):
    """装置不在：行为与接线前一致（对象级隐藏），并在 warnings 里说清退了哪条路。"""
    iso, kernel, scene, objs, geometry = world.iso, world.kernel, world.scene, world.objs, world.geometry
    world.kit.port_available = lambda name: False
    scene.render = _render_settings()
    scene.display = types.SimpleNamespace(render_aa="8", shading=types.SimpleNamespace())
    scene.camera = None
    seen = {}

    def fake_render_internal(targets, views, res, outdir, tag, opt):
        seen["lid_hidden"] = objs["lid"].hide_render
        seen["layers"] = [layer.name for layer in scene.view_layers]
        return [{"name": "front", "path": str(tmp_path / "t_front.png"), "ms": 1}]

    monkeypatch.setattr(geometry, "_render_internal", fake_render_internal)
    opt = {"outdir": str(tmp_path), "via": "internal", "views": [{"name": "front"}],
           "res": [64, 64], "tag": "t", "margin": 1.1, "lens": 50.0, "sheet_cols": 0}

    out = geometry._render_views([objs["box"]], opt, "t")

    assert seen["lid_hidden"] is True, "旧路径靠 hide_render 藏别人"
    assert seen["layers"] == ["ViewLayer"], "旧路径不许建临时层"
    assert out["isolation"]["used"] is False
    assert out["isolation"]["fallback"]["ok"] is True
    assert any("退回对象级" in line for line in out["warnings"]), out["warnings"]
    assert objs["lid"].hide_render is False


def test_cleanup_helpers_release_the_isolation_handle(world, monkeypatch):
    """refsheet / turntable 的收尾必须 exit 装置（异常路径也会走到这两个 finally）。"""
    released = {}

    class _Handle:
        def release(self):
            released["calls"] = released.get("calls", 0) + 1
            return {"used": True, "device": {"verdict": "pass"}, "fallback": None, "error": None}

    monkeypatch.setattr(world.present, "_present_state_restore", lambda sc, st: None)
    monkeypatch.setattr(world.api, "_present_state_restore", lambda sc, st: None)
    record = world.present._tt_cleanup(world.scene, None, None, _Handle(), {"render": {}})
    assert released["calls"] == 1
    assert record["device"]["verdict"] == "pass"
    record = world.api._rs_cleanup(world.scene, None, None, _Handle(), {"render": {}})
    assert released["calls"] == 2
    assert record["device"]["verdict"] == "pass"
    assert world.present._tt_cleanup(world.scene, None, None, None, {"render": {}}) is None
