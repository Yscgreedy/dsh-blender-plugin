# -*- coding: utf-8 -*-
"""只读出图临时 ViewLayer 隔离装置（runtime/py/render/view_impl/isolation.py）。

钉住四件事（全部无 Blender：装置顶层不 import bpy，scene/window/对象都是 fake）：

1. 主 ViewLayer 零污染：集合 exclude / hide_viewport 与对象 hide_render / hide_viewport 在
   调用前后**逐项相等**（iso_signature + iso_sig_diff 都给证据）；
2. 异常路径（出图中途 raise）也删临时层、恢复 window.view_layer、还原对象属性；
3. 连续两次调用不残留 _dsh_ro_capture（同名不堆积；上一次崩溃留下的同前缀层先被清掉）；
4. 回执的 degraded 触发条件：恢复失败 / 主层被污染 / 临时层没删掉 / 装置没装上（fail）。

真机语义（多视图层渲染是否只写一张 PNG、Blender 真报告 exclude 回读）属**未覆盖项**：
本机没有 Blender，见 PR 回传里标为 pending 真机验证。
"""
from __future__ import annotations

import importlib.util
import os
import pathlib
import sys
import types

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[3]
ISO_FILE = ROOT / "runtime" / "py" / "render" / "view_impl" / "isolation.py"


def _load():
    """按文件加载（不走包 import）：证明装置真的不依赖 bpy 与包上下文。"""
    spec = importlib.util.spec_from_file_location("dsh_view_isolation_under_test", ISO_FILE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture()
def iso():
    module = _load()
    module._ACTIVE.clear()
    module._OPEN.clear()
    yield module
    module._ACTIVE.clear()
    module._OPEN.clear()


# ---------------------------------------------------------------- fake bpy（只做装置用到的语义）

class FakeObject:
    def __init__(self, name, hide_render=False, hide_viewport=False, type_="MESH"):
        self.name = name
        self.hide_render = hide_render
        self.hide_viewport = hide_viewport
        self.type = type_

    def visible_get(self):
        return not (self.hide_render or self.hide_viewport)


class FakeCollection:
    def __init__(self, name):
        self.name = name
        self.objects = []
        self.children = []

    def add(self, *objects):
        self.objects.extend(objects)
        return self


class FakeLayerCollection:
    """新建视图层 = 所有集合都 include（exclude=False），与 Blender 的默认一致。"""

    def __init__(self, collection):
        self.collection = collection
        self.name = collection.name
        self.children = [FakeLayerCollection(child) for child in collection.children]
        self.exclude = False
        self.hide_viewport = False


class FakeViewLayer:
    def __init__(self, name, layer_collection, objects):
        self.name = name
        self.use = True
        self.layer_collection = layer_collection
        self.objects = objects
        self.update_calls = 0

    def update(self):
        self.update_calls += 1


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
        if self._active is not None:
            return self._active
        return self._layers[0] if self._layers else None

    @active.setter
    def active(self, layer):
        if layer not in self._layers:
            raise ValueError("layer not in scene")
        self._active = layer

    def new(self, name):
        if name in self.names:
            raise ValueError("view layer %r already exists" % name)
        layer = FakeViewLayer(name, FakeLayerCollection(self._scene.collection), self._scene.objects)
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


class FakeObjectList(list):
    """scene.objects 的替身：Blender 的集合有 .get(name)，对象级还原路径要用它。"""

    def get(self, name, default=None):
        for ob in self:
            if getattr(ob, "name", None) == name:
                return ob
        return default


class FakeWindow:
    def __init__(self, layer, fail_after=None):
        self._layer = layer
        self._sets = 0
        self.fail_after = fail_after

    @property
    def view_layer(self):
        return self._layer

    @view_layer.setter
    def view_layer(self, layer):
        self._sets += 1
        if self.fail_after is not None and self._sets > self.fail_after:
            raise RuntimeError("window.view_layer refused (fake)")
        self._layer = layer


class FakeScene:
    def __init__(self, collection, objects):
        self.collection = collection
        self.objects = FakeObjectList(objects)
        self.view_layers = FakeViewLayers(self)


class _RNAState:
    def __init__(self, name, scene):
        self.name = name
        self.use = True
        self.layer_collection = FakeLayerCollection(scene.collection)
        self.objects = scene.objects
        self.update_calls = 0
        self.force_use_false = False


class _RNAViewLayer:
    """Blender 5.3 RNA wrapper 替身：每次取值都是新 Python 对象，属性回写同一底层状态。"""

    def __init__(self, state):
        self._state = state

    @property
    def name(self):
        return self._state.name

    @property
    def use(self):
        return self._state.use

    @use.setter
    def use(self, value):
        if self._state.force_use_false and bool(value):
            self._state.use = False
            return
        self._state.use = bool(value)

    @property
    def layer_collection(self):
        return self._state.layer_collection

    @property
    def objects(self):
        return self._state.objects

    def update(self):
        self._state.update_calls += 1


class _RNAViewLayers:
    """没有 active 属性（Blender 5.3 scene.view_layers），每次迭代/索引返回新的 wrapper。"""

    def __init__(self, scene):
        self._scene = scene
        self._layers = []
        self.force_new_use_false = False

    def __iter__(self):
        return iter([_RNAViewLayer(state) for state in self._layers])

    def __len__(self):
        return len(self._layers)

    def __getitem__(self, index):
        return _RNAViewLayer(self._layers[index])

    @property
    def names(self):
        return [state.name for state in self._layers]

    def new(self, name):
        if name in self.names:
            raise ValueError("view layer %r already exists" % name)
        state = _RNAState(name, self._scene)
        state.force_use_false = bool(self.force_new_use_false)
        state.use = not state.force_use_false
        self._layers.append(state)
        return _RNAViewLayer(state)

    def remove(self, layer):
        name = str(getattr(layer, "name", ""))
        for index, state in enumerate(self._layers):
            if state.name == name:
                self._layers.pop(index)
                return
        raise ValueError("layer not in scene")


class _RNAWindow:
    def __init__(self, scene):
        self._scene = scene
        self._layer_name = None

    @property
    def view_layer(self):
        for layer in self._scene.view_layers:
            if layer.name == self._layer_name:
                return layer
        return None

    @view_layer.setter
    def view_layer(self, layer):
        self._layer_name = str(getattr(layer, "name", ""))


def make_rna_scene():
    scene, _window = make_scene()
    scene.view_layers = _RNAViewLayers(scene)
    scene.view_layers.new("ViewLayer")
    scene.view_layers.new("AltLayer")
    window = _RNAWindow(scene)
    window.view_layer = list(scene.view_layers)[0]
    return scene, window


def make_scene():
    """场景骨架：

        Scene(主集合)            objects: Root（直接挂在主集合）
          ├─ Parts               objects: Box, Lid
          └─ LightRig            objects: Key（只有灯）
    """
    root = FakeCollection("Scene")
    parts = FakeCollection("Parts")
    lights = FakeCollection("LightRig")
    root.children = [parts, lights]
    objects = [FakeObject("Root"), FakeObject("Box"), FakeObject("Lid"),
               FakeObject("Key", hide_render=False, type_="LIGHT")]
    root.objects = FakeObjectList([objects[0]])
    parts.objects = FakeObjectList([objects[1], objects[2]])
    lights.objects = FakeObjectList([objects[3]])
    scene = FakeScene(root, objects)
    scene.view_layers.new("ViewLayer")
    scene.view_layers.active = scene.view_layers[0]
    window = FakeWindow(scene.view_layers.active)
    return scene, window


def _snap(iso, scene, window, layer=None):
    """测试自己拍的快照（集合与对象显隐逐项；默认取当前活跃层 = 主层）。"""
    return iso.iso_signature(layer if layer is not None else window.view_layer, scene.objects)


def _collections_only(sig):
    """只留集合级键（exclude / hide_viewport）：主层"集合可见性不变"就是这一半逐项相等。"""
    return dict((key, value) for key, value in sig.items() if key.startswith("collection:"))


def _layer_names(scene):
    return [layer.name for layer in scene.view_layers]


def _iso_layers(scene, prefix="_dsh_ro_capture"):
    return [name for name in _layer_names(scene) if name.startswith(prefix)]


# ---------------------------------------------------------------- 纯逻辑：方案口径

def test_plan_excludes_collections_without_kept_objects(iso):
    tree = [{"path": "", "parent": "", "objects": ["Root"]},
            {"path": "Parts", "parent": "", "objects": ["Box", "Lid"]},
            {"path": "Parts/Sub", "parent": "Parts", "objects": []},
            {"path": "LightRig", "parent": "", "objects": ["Key"]}]
    plan = iso.iso_plan(["Box"], tree)
    assert plan["isolate"] is True
    assert plan["kept"] == ["Box"]
    # 与 Box 无关的集合整棵排除（集合级，主层零污染）
    assert plan["exclude"] == ["LightRig", "Parts/Sub"]
    # 同集合的 Lid 与主集合上的 Root 只能退回对象级
    assert plan["object_hide"] == ["Lid", "Root"]
    assert plan["counts"] == {"exclude": 2, "object_hide": 2, "kept": 1}


def test_plan_keeps_parent_collections_of_nested_kept_object(iso):
    tree = [{"path": "", "parent": "", "objects": []},
            {"path": "Assembly", "parent": "", "objects": []},
            {"path": "Assembly/Bolt", "parent": "Assembly", "objects": ["Bolt"]}]
    plan = iso.iso_plan(["Bolt"], tree)
    assert plan["exclude"] == [], "保留对象的父集合不能被排掉（否则对象根本不在这个层里）"
    assert plan["object_hide"] == []


def test_lights_only_collection_is_hidden_at_layer_level_not_object_level(iso):
    # QC 白模/单件隔离的典型现场：灯单独放一个集合 → 能整棵排除，一个 hide_render 都不用改
    tree = [{"path": "", "parent": "", "objects": []},
            {"path": "LightRig", "parent": "", "objects": ["Key", "Fill"]},
            {"path": "Body", "parent": "", "objects": ["Box"]}]
    plan = iso.iso_plan(["Box"], tree)
    assert plan["exclude"] == ["LightRig"]
    assert plan["object_hide"] == [], "纯灯集合不该退回对象属性（那才是撞车根因）"


def test_plan_without_keep_is_a_no_op_isolation(iso):
    plan = iso.iso_plan(None, [{"path": "Parts", "parent": "", "objects": ["Box"]}])
    assert plan["isolate"] is False
    assert plan["exclude"] == [] and plan["object_hide"] == []
    assert "no_keep" in plan["reason"]


def test_plan_reports_unresolved_keep_names(iso):
    tree = [{"path": "Parts", "parent": "", "objects": ["Box"]}]
    plan = iso.iso_plan(["Box", "Ghost"], tree)
    assert plan["kept"] == ["Box"] and plan["unresolved"] == ["Ghost"]


def test_unique_name_never_piles_up(iso):
    assert iso.iso_unique_name("_dsh_ro_capture", []) == "_dsh_ro_capture"
    assert iso.iso_unique_name("_dsh_ro_capture", ["_dsh_ro_capture"]) == "_dsh_ro_capture_2"
    assert iso.iso_unique_name("_dsh_ro_capture", ["_dsh_ro_capture", "_dsh_ro_capture_2"]) == "_dsh_ro_capture_3"


def test_sig_diff_is_item_by_item(iso):
    before = {"collection:/:exclude": False, "object:Box:hide_render": False}
    assert iso.iso_sig_diff(before, dict(before)) == {"same": True, "changed": [], "checked": 2}
    after = dict(before, **{"object:Box:hide_render": True})
    diff = iso.iso_sig_diff(before, after)
    assert diff["same"] is False
    assert diff["changed"] == [{"key": "object:Box:hide_render", "before": False, "after": True}]


# ---------------------------------------------------------------- 主 ViewLayer 零污染

def test_main_view_layer_is_untouched_while_isolating(iso):
    scene, window = make_scene()
    main = window.view_layer
    before = _snap(iso, scene, window, main)
    state = iso.iso_begin(keep=["Box"], tag="unit", scene=scene, window=window)
    assert state["ok"] is True
    assert state["layer_name"].startswith(iso.ISO_PREFIX), "临时层名必须带前缀"
    # 隔离期间：主层的**集合可见性**逐项不许变（对象级残余是文档化的最小代价，退出必还原）
    during = _snap(iso, scene, window, main)
    assert _collections_only(during) == _collections_only(before), "主层集合 exclude 不许被隔离动作改到"
    changed_objects = sorted(set(key for key, value in during.items()
                                 if key.startswith("object:") and before.get(key) != value))
    assert changed_objects == ["object:Lid:hide_render", "object:Root:hide_render"], \
        "只有同集合/主集合上的非保留对象退回对象级（其余都必须走集合排除）"
    assert [layer.name for layer in scene.view_layers if layer.use] == [state["layer_name"]], \
        "其他视图层必须挂起（一次渲一张）"
    receipt = iso.iso_end(state)
    assert receipt["verdict"] == "pass", receipt
    assert receipt["main_view_layer_untouched"] is True
    assert receipt["restore"]["main_diff"] == []
    assert _snap(iso, scene, window, main) == before, "退出后主层与调用前逐项相等"


def test_rna_wrapper_identity_differs_and_temp_layer_stays_enabled(iso):
    """Blender 5.3：view_layers 每次取值是新 RNA wrapper —— 必须按 name 比较，临时层不能自挂起。"""
    scene, window = make_rna_scene()
    first = list(scene.view_layers)[0]
    assert first is not list(scene.view_layers)[0], "fake 必须复现每次取值都是新 wrapper"
    state = iso.iso_begin(keep=["Box"], tag="rna", scene=scene, window=window)
    assert state["ok"] is True, state["errors"]
    uses = dict((layer.name, layer.use) for layer in scene.view_layers)
    assert uses == {"ViewLayer": False, "AltLayer": False, state["layer_name"]: True}
    assert state["suspended"] == ["ViewLayer", "AltLayer"], "回执不许把临时层列为 suspended"
    assert state["layer_name"] not in state["suspended"]
    receipt = iso.iso_end(state)
    assert receipt["verdict"] == "pass", receipt
    assert [item["name"] for item in receipt["restore"]["suspended"]] == ["ViewLayer", "AltLayer"]
    assert sorted(layer.name for layer in scene.view_layers) == ["AltLayer", "ViewLayer"]
    assert all(layer.use for layer in scene.view_layers)


def test_temp_layer_that_cannot_stay_enabled_is_fail_not_pass(iso):
    """临时层 use 保不住 = 渲染必为空图：装置必须 fail（不许静默 pass），且退出仍清理。"""
    scene, window = make_rna_scene()
    scene.view_layers.force_new_use_false = True
    state = iso.iso_begin(keep=["Box"], tag="rna-broken", scene=scene, window=window)
    assert state["ok"] is False
    assert any("use" in str(err) for err in state["errors"]), state["errors"]
    receipt = iso.iso_end(state)
    assert receipt["verdict"] == "fail", receipt
    assert sorted(layer.name for layer in scene.view_layers) == ["AltLayer", "ViewLayer"]
    assert all(layer.use for layer in scene.view_layers)


def test_background_without_scene_view_layers_active_uses_no_window(iso):
    """Blender 5.3 scene.view_layers 没有 active：无窗口分支走 no_window，不阻塞且如实记录。"""
    scene, _window = make_rna_scene()
    state = iso.iso_begin(keep=["Box"], tag="bg53", scene=scene, window=None)
    assert state["ok"] is True, state["errors"]
    assert state["active"]["method"] == "no_window" and state["active"]["ok"] is True
    uses = dict((layer.name, layer.use) for layer in scene.view_layers)
    assert uses == {"ViewLayer": False, "AltLayer": False, state["layer_name"]: True}
    receipt = iso.iso_end(state)
    assert receipt["verdict"] == "pass", receipt
    assert receipt["active_layer"]["method"] == "no_window"
    assert sorted(layer.name for layer in scene.view_layers) == ["AltLayer", "ViewLayer"]
    assert all(layer.use for layer in scene.view_layers)


def test_receipt_explicitly_lists_global_hide_render_changes(iso):
    """对象级兜底改的是全局 hide_render：回执必须逐项列出（名字/原值/期间值/还原值）。"""
    scene, window = make_scene()
    state = iso.iso_begin(keep=["Box"], tag="global", scene=scene, window=window)
    begin = iso.iso_receipt(state)
    changes = begin["global_hide_render"]
    assert sorted(item["name"] for item in changes) == ["Lid", "Root"]
    assert all(item["before"] is False and item["during"] is True for item in changes)
    assert sorted(begin["object_hidden"]) == ["Lid", "Root"]
    end = iso.iso_end(state)
    assert end["verdict"] == "pass", end
    assert sorted(item["name"] for item in end["global_hide_render"]) == ["Lid", "Root"]
    assert all(item["after"] is False for item in end["global_hide_render"])


def test_object_level_fallback_restores_original_values(iso):
    scene, window = make_scene()
    lid = scene.objects[2]
    lid.hide_render = True                      # 原本就隐藏：还原必须回到 True，不是回到 False
    before = _snap(iso, scene, window, window.view_layer)
    with iso.iso_scope(keep=["Box"], scene=scene, window=window) as scope:
        assert lid.hide_render is True
    assert scope.receipt["verdict"] == "pass"
    assert lid.hide_render is True
    assert _snap(iso, scene, window) == before


def test_active_view_layer_is_switched_and_restored(iso):
    scene, window = make_scene()
    main = window.view_layer
    state = iso.iso_begin(keep=["Box"], scene=scene, window=window)
    assert window.view_layer is state["_layer"], "出图期间活跃层 = 临时层"
    assert state["active"]["method"] == "window" and state["active"]["ok"] is True
    receipt = iso.iso_end(state)
    assert window.view_layer is main
    assert receipt["active_layer"]["before"] == main.name
    assert receipt["restore"]["active"]["after"] == main.name
    assert receipt["restore"]["active"]["ok"] is True


def test_background_without_window_uses_use_flags(iso):
    # --background：没有 window，渲染按 ViewLayer.use 选层，不需要切活跃层
    scene, _window = make_scene()
    state = iso.iso_begin(keep=["Box"], scene=scene, window=None)
    assert state["active"]["method"] == "scene"
    receipt = iso.iso_end(state)
    assert receipt["verdict"] == "pass", receipt
    assert scene.view_layers.active.name == "ViewLayer"


def test_background_is_not_degraded_when_active_layer_is_read_only(iso):
    # 无头/后台：scene.view_layers.active 可能不可写 —— 渲染按 use 选层，不该因此判 degraded
    scene, _window = make_scene()

    class _ReadOnlyActive(FakeViewLayers):
        @property
        def active(self):
            return self._layers[0]

        @active.setter
        def active(self, layer):
            raise AttributeError("active 是只读的（fake）")

    scene.view_layers = _ReadOnlyActive(scene)
    scene.view_layers.new("ViewLayer")
    receipt = iso.iso_end(iso.iso_begin(keep=["Box"], scene=scene, window=None))
    assert receipt["verdict"] == "pass", receipt["reason"]
    assert receipt["active_layer"]["method"] == "no_window"
    assert "use" in receipt["active_layer"]["note"]


def test_degraded_when_the_gui_active_layer_cannot_be_switched(iso):
    # GUI 有窗口时必须切得过去：切不过去 = 出图期间活跃层不是临时层 → degraded（不静默）
    scene, window = make_scene()
    window.fail_after = 0
    receipt = iso.iso_end(iso.iso_begin(keep=["Box"], scene=scene, window=window))
    assert receipt["verdict"] == "degraded"
    assert "active_switch_unsupported" in receipt["reason"]
    assert receipt["restore"]["layer_removed"] is True


def test_isolating_without_keep_changes_nothing_but_the_layer(iso):
    scene, window = make_scene()
    before = _snap(iso, scene, window)
    receipt = iso.iso_end(iso.iso_begin(keep=None, scene=scene, window=window))
    assert receipt["isolate"] is False and receipt["excluded_count"] == 0
    assert receipt["object_hidden_count"] == 0
    assert _snap(iso, scene, window) == before
    assert receipt["verdict"] == "pass"


# ---------------------------------------------------------------- 异常路径 / 无残留

def test_exception_mid_capture_still_restores(iso):
    scene, window = make_scene()
    main = window.view_layer
    before = _snap(iso, scene, window)
    scope = iso.iso_scope(keep=["Box"], scene=scene, window=window)
    with pytest.raises(RuntimeError, match="渲染中途炸了"):
        with scope:
            assert _layer_names(scene) != ["ViewLayer"]
            raise RuntimeError("渲染中途炸了")
    receipt = scope.receipt
    assert receipt is not None, "异常路径也必须留下回执"
    assert receipt["verdict"] == "pass", receipt
    assert receipt["restore"]["layer_removed"] is True
    assert window.view_layer is main
    assert _iso_layers(scene) == []
    assert _snap(iso, scene, window) == before


def test_two_calls_leave_no_capture_layer_behind(iso):
    scene, window = make_scene()
    names = []
    for index in range(2):
        with iso.iso_scope(keep=["Box"], scene=scene, window=window) as scope:
            names.append(scope.state["layer_name"])
            assert _layer_names(scene).count(scope.state["layer_name"]) == 1
        assert _iso_layers(scene) == []
    assert names == [iso.ISO_PREFIX, iso.ISO_PREFIX], "每次都用同一个规范名（不留 _2/_3）"


def test_stale_layer_from_a_crash_is_purged_first(iso):
    scene, window = make_scene()
    stale = scene.view_layers.new(iso.ISO_PREFIX)          # 上一次崩溃留下的
    stale.layer_collection.children[0].exclude = True
    receipt = iso.iso_end(iso.iso_begin(keep=["Box"], scene=scene, window=window))
    assert receipt["stale_purged"] == [iso.ISO_PREFIX]
    assert _iso_layers(scene) == []
    assert receipt["verdict"] == "pass", receipt


def test_nested_captures_do_not_destroy_each_other(iso):
    scene, window = make_scene()
    outer = iso.iso_begin(keep=["Box"], tag="outer", scene=scene, window=window)
    inner = iso.iso_begin(keep=["Lid"], tag="inner", scene=scene, window=window)
    assert outer["layer_name"] != inner["layer_name"], "嵌套时换一个名字，不抢同一个层"
    assert outer["layer_name"] in _layer_names(scene), "内层不许清掉外层正在用的临时层"
    assert iso.iso_end(inner)["restore"]["layer_removed"] is True
    assert iso.iso_end(outer)["restore"]["layer_removed"] is True
    assert _iso_layers(scene) == []


# ---------------------------------------------------------------- 回执 degraded / fail 的触发条件

def test_degraded_when_the_temp_layer_cannot_be_removed(iso):
    scene, window = make_scene()
    state = iso.iso_begin(keep=["Box"], scene=scene, window=window)
    scene.view_layers.fail_remove = True
    receipt = iso.iso_end(state)
    assert receipt["verdict"] == "degraded"
    assert receipt["restore"]["layer_removed"] is False
    codes = [problem["code"] for problem in iso.iso_problems(state)]
    assert "layer_left" in codes
    assert "临时视图层" in receipt["reason"]


def test_degraded_when_the_active_layer_cannot_be_restored(iso):
    scene, window = make_scene()
    window.fail_after = 1                                     # 第一次切去临时层成功，还原时抛错
    state = iso.iso_begin(keep=["Box"], scene=scene, window=window)
    receipt = iso.iso_end(state)
    assert receipt["verdict"] == "degraded"
    assert receipt["restore"]["active"]["ok"] is False
    assert "window.view_layer refused" in receipt["reason"]
    assert receipt["reason"].startswith("layer_left") or "active_not_restored" in receipt["reason"]


def test_main_layer_pollution_is_reported_not_swallowed(iso):
    scene, window = make_scene()
    main = window.view_layer
    with iso.iso_scope(keep=["Box"], scene=scene, window=window) as scope:
        main.layer_collection.children[0].exclude = True                 # 模拟"有人偷偷改主层"
    receipt = scope.receipt
    assert receipt["main_view_layer_untouched"] is False
    assert receipt["verdict"] == "degraded"
    assert "main_view_layer_polluted" in receipt["reason"]
    assert [item["key"] for item in receipt["restore"]["main_diff"]] == ["collection:Parts:exclude"]


def test_fail_when_the_device_cannot_be_installed(iso):
    receipt = iso.iso_end(iso.iso_begin(keep=["Box"], scene=object(), window=None))
    assert receipt["verdict"] == "fail"
    assert receipt["ok"] is False
    assert "view_layers" in " ".join(receipt["errors"])
    assert iso.iso_verdict({"ok": False}) == "fail"


def test_receipt_is_structured_and_json_safe(iso):
    import json

    scene, window = make_scene()
    receipt = iso.iso_end(iso.iso_begin(keep=["Box"], tag="qc", scene=scene, window=window))
    assert set(["version", "device", "prefix", "layer", "excluded_collections", "object_hidden",
                "suspended_layers", "active_layer", "restore", "main_view_layer_untouched",
                "verdict", "reason", "errors"]).issubset(receipt)
    assert receipt["device"] == "temp_view_layer" and receipt["tag"] == "qc"
    assert receipt["layer"].startswith(iso.ISO_PREFIX)
    assert json.loads(json.dumps(receipt)) == receipt, "回执必须 JSON 可序列化（会进 CHANNELS / 工具面）"


# ---------------------------------------------------------------- 跨 blender_py 调用的句柄式入口

def test_open_close_by_handle(iso):
    scene, window = make_scene()
    opened = iso.iso_open(keep=["Box"], tag="part-a", scene=scene, window=window)
    assert opened["handle"] == "part-a"
    assert opened["excluded_collections"] == ["LightRig"]
    assert iso.iso_status()["open"] == ["part-a"]
    closed = iso.iso_close("part-a")
    assert closed["verdict"] == "pass"
    assert _iso_layers(scene) == []
    assert iso.iso_status()["open"] == []


def test_unknown_handle_is_not_silently_ok(iso):
    out = iso.iso_close("nope")
    assert out["ok"] is False and out["verdict"] == "fail"
    assert "未知隔离句柄" in out["error"]


def test_close_all_closes_every_open_handle(iso):
    scene, window = make_scene()
    iso.iso_open(keep=["Box"], key="a", scene=scene, window=window)
    iso.iso_open(keep=["Lid"], key="b", scene=scene, window=window)
    out = iso.iso_close()
    assert out["ok"] is True and out["verdict"] == "pass"
    assert [item["handle"] for item in out["closed"]] == ["b", "a"]
    assert _iso_layers(scene) == []
    assert iso.iso_close()["verdict"] == "fail"


def test_open_with_the_same_key_replaces_the_old_handle(iso):
    scene, window = make_scene()
    iso.iso_open(keep=["Box"], key="k", scene=scene, window=window)
    second = iso.iso_open(keep=["Lid"], key="k", scene=scene, window=window)
    assert second["replaced"]["verdict"] == "pass"
    assert len(_iso_layers(scene)) == 1, "替换时旧层必须先收掉（不堆积）"
    assert iso.iso_close("k")["verdict"] == "pass"

# ---------------------------------------------------------------- 接线：ink 通道走装置（不再改主层）

def _channels_module():
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from runtime.py.render.channels_impl import metrics as channels

    return channels


@pytest.fixture()
def fake_bpy_background(monkeypatch):
    """--background 口径的 bpy：没有 window（渲染按 ViewLayer.use 选层）。"""
    module = types.ModuleType("bpy")
    module.context = types.SimpleNamespace(scene=None, window=None)
    monkeypatch.setitem(sys.modules, "bpy", module)
    monkeypatch.delitem(sys.modules, "dsh_view_isolation", raising=False)
    yield module
    monkeypatch.delitem(sys.modules, "dsh_view_isolation", raising=False)


def test_ink_channel_isolates_on_the_temp_layer(tmp_path, monkeypatch, fake_bpy_background):
    channels = _channels_module()
    scene, _window = make_scene()
    main = scene.view_layers[0]
    device = channels._isolation()
    before = dict((key, value) for key, value in device.iso_signature(main, scene.objects).items()
                  if key.startswith("collection:"))
    during = {}

    def fake_render(scene_arg, path, transparent=None, freestyle=False):
        during["used"] = [layer.name for layer in scene_arg.view_layers if layer.use]
        during["layers"] = [layer.name for layer in scene_arg.view_layers]
        during["main_collections"] = dict((key, value) for key, value
                                          in device.iso_signature(main, scene_arg.objects).items()
                                          if key.startswith("collection:"))
        during["lid_hidden"] = scene_arg.objects.get("Lid").hide_render
        with open(path, "wb") as handle:
            handle.write(b"png")
        return path

    monkeypatch.setattr(channels, "_render_still", fake_render)
    evidence = {}
    path = channels._ink_png(scene, str(tmp_path), 12, ["Box"], evidence)

    assert path == os.path.join(str(tmp_path), "ink_0012.png") and os.path.exists(path)
    record = evidence["isolations"]["ink"]
    assert record["device"]["verdict"] == "pass", record["device"]
    assert record["device"]["layer"].startswith("_dsh_ro_capture")
    assert record["device"]["excluded_collections"] == ["LightRig"], "无关集合必须在临时层上排掉"
    assert sorted(record["device"]["object_hidden"]) == ["Lid", "Root"]
    assert during["used"] == ["_dsh_ro_capture"], "出图时只有临时层参与渲染（一次渲一张）"
    assert during["main_collections"] == before, "出图期间主层集合可见性逐项不变"
    assert during["lid_hidden"] is True, "同集合对象只能对象级隐藏（Blender 没有按层藏单对象的渲染开关）"
    assert scene.objects.get("Lid").hide_render is False, "退出后对象级残余必须还原"
    assert _iso_layers(scene) == []
    assert channels.isolation_verdict(evidence["isolations"]) == ("pass", None)


def test_ink_channel_falls_back_and_reports_degraded_without_view_layers(tmp_path, monkeypatch,
                                                                       fake_bpy_background):
    channels = _channels_module()
    objects = FakeObjectList([FakeObject("ink_lines"), FakeObject("Body")])
    scene = types.SimpleNamespace(collection=FakeCollection("Scene"), objects=objects)
    during = {}

    def fake_render(scene_arg, path, transparent=None, freestyle=False):
        during["body_hidden"] = scene_arg.objects.get("Body").hide_render
        with open(path, "wb") as handle:
            handle.write(b"png")
        return path

    monkeypatch.setattr(channels, "_render_still", fake_render)
    evidence = {}
    path = channels._ink_png(scene, str(tmp_path), 3, ["ink_lines"], evidence)

    assert os.path.exists(path)
    record = evidence["isolations"]["ink"]
    assert record["device"]["verdict"] == "fail", "没有 scene.view_layers = 装置装不上"
    assert record["fallback"]["ok"] is True
    assert during["body_hidden"] is True, "退回对象级时才允许改 hide_render"
    assert objects.get("Body").hide_render is False, "退回路径也必须原值还原"
    verdict, reason = channels.isolation_verdict(evidence["isolations"])
    assert verdict == "degraded", "退回对象级是 degraded，不是 pass"
    assert "退回对象级" in reason


def test_ink_channel_reports_fail_when_there_is_no_path_at_all(monkeypatch, fake_bpy_background):
    channels = _channels_module()
    verdict, reason = channels.isolation_verdict(
        {"ink": {"device": {"verdict": "fail", "reason": "拿不到 scene.view_layers"}, "fallback": None}})
    assert verdict == "fail"
    assert "view_layers" in reason
    assert channels.isolation_verdict({}) == ("pass", None)
