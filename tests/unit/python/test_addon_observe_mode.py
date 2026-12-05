"""Unit tests for Issue #57: AI Safe Observe Mode (_DSH_Observe + hotkeys + takeover)."""

from __future__ import annotations

import importlib
import types

import bpy_stub

bpy = bpy_stub.install()

registration = importlib.import_module("extension.dsh_blender_bridge.registration")
observe = importlib.import_module("extension.dsh_blender_bridge.ui.observe")
activity_mod = importlib.import_module("extension.dsh_blender_bridge.recorders.activity")
panels_index = importlib.import_module("extension.dsh_blender_bridge.ui.panels.index")


class _FakeLayerCollection:
    def __init__(self, name: str, exclude: bool = False, hide_viewport: bool = False, children=()):
        self.name = name
        self.collection = types.SimpleNamespace(name=name)
        self.exclude = exclude
        self.hide_viewport = hide_viewport
        self.children = list(children)


class _FakeViewLayer:
    def __init__(self, name: str, children=()):
        self.name = name
        self.layer_collection = _FakeLayerCollection("Master Collection", children=children)


class _FakeViewLayers:
    def __init__(self, layers):
        self._layers = list(layers)

    def __iter__(self):
        return iter(self._layers)

    def __len__(self):
        return len(self._layers)

    def get(self, name: str):
        for layer in self._layers:
            if layer.name == name:
                return layer
        return None

    def new(self, name: str):
        master_children = [
            _FakeLayerCollection(child.name)
            for child in self._layers[0].layer_collection.children
        ]
        layer = _FakeViewLayer(name, children=master_children)
        self._layers.append(layer)
        return layer

    def remove(self, layer):
        self._layers.remove(layer)


class _FakeLayout:
    def __init__(self):
        self.ops = []
        self.labels = []
        self.alert = False

    def row(self, align=False):
        child = _FakeLayout()
        self.ops.append(("ROW", child))
        return child

    def box(self):
        child = _FakeLayout()
        self.ops.append(("BOX", child))
        return child

    def operator(self, idname, text="", icon="NONE"):
        self.ops.append(("OP", idname, text, icon))
        return types.SimpleNamespace()

    def label(self, text="", icon="NONE"):
        self.labels.append((text, icon))

    def prop(self, *args, **kwargs):
        pass


def _collect_ops(layout):
    found = []
    for entry in layout.ops:
        if entry[0] == "OP":
            found.append(entry[1:])
        elif entry[0] in ("ROW", "BOX"):
            found.extend(_collect_ops(entry[1]))
    return found


def _make_context(scene=None, extra_layers=()):
    orig_vl = _FakeViewLayer(
        "ViewLayer",
        children=[_FakeLayerCollection("Collection", exclude=False, hide_viewport=False)],
    )
    sc = scene or types.SimpleNamespace(
        name="Scene",
        dshbb_observe_mode=False,
        dshbb_observe_prev_layer="",
        dshbb_ai_paused=False,
    )
    sc.view_layers = _FakeViewLayers([orig_vl, *extra_layers])
    win = types.SimpleNamespace(view_layer=orig_vl)
    wm = getattr(bpy.context, "window_manager", None)
    ctx = types.SimpleNamespace(scene=sc, window=win, view_layer=orig_vl, window_manager=wm)
    return ctx, sc, win, orig_vl


def test_enter_and_exit_observe_mode_isolates_view_layer():
    ctx, sc, win, orig_vl = _make_context()

    assert observe.enter_observe_mode(ctx) is True
    assert sc.dshbb_observe_mode is True
    assert sc.dshbb_observe_prev_layer == "ViewLayer"
    obs_vl = sc.view_layers.get("_DSH_Observe")
    assert obs_vl is not None
    assert win.view_layer is obs_vl

    # Mutating _DSH_Observe visibility does not touch the original ViewLayer.
    obs_vl.layer_collection.children[0].exclude = True
    obs_vl.layer_collection.children[0].hide_viewport = True
    assert orig_vl.layer_collection.children[0].exclude is False
    assert orig_vl.layer_collection.children[0].hide_viewport is False

    assert observe.exit_observe_mode(ctx, remove_layer=True) is True
    assert sc.dshbb_observe_mode is False
    assert sc.dshbb_observe_prev_layer == ""
    assert win.view_layer is orig_vl
    assert sc.view_layers.get("_DSH_Observe") is None


def test_exit_observe_mode_handles_missing_prev_layer_and_single_layer_safely():
    ctx, sc, win, orig_vl = _make_context()
    observe.enter_observe_mode(ctx)
    sc.dshbb_observe_prev_layer = "DeletedLayer"

    assert observe.exit_observe_mode(ctx, remove_layer=True) is True
    assert win.view_layer is orig_vl
    assert sc.view_layers.get("_DSH_Observe") is None

    # Edge case: if _DSH_Observe is the only remaining layer, exit must not crash.
    solo = _FakeViewLayer("_DSH_Observe")
    sc2 = types.SimpleNamespace(
        dshbb_observe_mode=True,
        dshbb_observe_prev_layer="ViewLayer",
        view_layers=_FakeViewLayers([solo]),
    )
    win2 = types.SimpleNamespace(view_layer=solo)
    ctx2 = types.SimpleNamespace(scene=sc2, window=win2, view_layer=solo)
    assert observe.exit_observe_mode(ctx2, remove_layer=True) is True
    assert sc2.dshbb_observe_mode is False
    assert len(sc2.view_layers) == 1


def test_block_edit_operator_poll_and_execute_mutates_nothing(monkeypatch):
    ctx, sc, _win, _orig = _make_context()
    monkeypatch.setattr(bpy, "context", ctx)

    assert observe.DSHBB_OT_ObserveBlockEdit.poll(ctx) is False
    observe.enter_observe_mode(ctx)
    assert observe.DSHBB_OT_ObserveBlockEdit.poll(ctx) is True

    reports = []
    op = observe.DSHBB_OT_ObserveBlockEdit()
    op.key_label = "G（移动）"
    op.report = lambda level, msg: reports.append((level, msg))
    result = op.execute(ctx)

    assert result == {"CANCELLED"}
    assert reports and "安全观察" in reports[0][1]
    assert "G（移动）" in reports[0][1]
    assert sc.dshbb_observe_mode is True


def test_observe_keymaps_cover_required_keys_and_clean_up():
    items = observe.register_observe_keymaps()
    assert len(items) == len(observe.OBSERVE_BLOCKED_KEYS)
    bound = {(kmi.type, kmi.ctrl, kmi.oskey, kmi.idname) for _km, kmi in items}
    for key_type, ctrl, oskey, _label in observe.OBSERVE_BLOCKED_KEYS:
        assert (key_type, ctrl, oskey, "dshbb.observe_block_edit") in bound
    assert ("Z", True, False, "dshbb.observe_block_edit") in bound
    assert ("Z", False, True, "dshbb.observe_block_edit") in bound

    km = items[0][0]
    assert len(km.keymap_items.items) == len(observe.OBSERVE_BLOCKED_KEYS)
    observe.unregister_observe_keymaps()
    assert km.keymap_items.items == []


def test_takeover_operator_exits_observe_and_pauses_ai(monkeypatch):
    ctx, sc, win, orig_vl = _make_context()
    monkeypatch.setattr(bpy, "context", ctx)
    observe.enter_observe_mode(ctx)
    assert sc.dshbb_ai_paused is False

    reports = []
    op = observe.DSHBB_OT_ObserveTakeover()
    op.report = lambda level, msg: reports.append((level, msg))
    result = op.execute(ctx)

    assert result == {"FINISHED"}
    assert sc.dshbb_observe_mode is False
    assert sc.dshbb_ai_paused is True
    assert win.view_layer is orig_vl
    assert sc.view_layers.get("_DSH_Observe") is None
    assert reports and reports[0][0] == {"WARNING"}


def test_activity_tracker_does_not_mark_human_modified_for_observe_view_layer(monkeypatch):
    ctx, sc, win, _orig = _make_context()
    monkeypatch.setattr(bpy, "context", ctx)

    tracker = activity_mod.ActivityTracker()
    tracker._scene_view_fp = {"camera": None, "view_layer": "_DSH_Observe", "excluded": ()}
    observe.enter_observe_mode(ctx)
    assert win.view_layer.name == "_DSH_Observe"

    obj = bpy.types.Object()
    obj.name = "Cube"
    obj.hide_get = lambda: True
    obj.hide_viewport = False
    obj.hide_render = False

    # First-sight Outliner Eye toggle inside _DSH_Observe (no data_flags): must NOT mark human_modified.
    depsgraph = types.SimpleNamespace(
        updates=[
            types.SimpleNamespace(
                id=obj,
                is_updated_geometry=False,
                is_updated_transform=False,
                is_updated_shading=False,
            )
        ]
    )
    tracker.note_depsgraph(depsgraph, now=100.0)
    assert tracker.drain_human_edits() == []
    assert tracker.observation_count >= 1

    # Real data mutation (e.g., dragging a Properties/Transform slider) STILL triggers human_modified.
    depsgraph_edit = types.SimpleNamespace(
        updates=[
            types.SimpleNamespace(
                id=obj,
                is_updated_geometry=True,
                is_updated_transform=False,
                is_updated_shading=False,
            )
        ]
    )
    tracker.note_depsgraph(depsgraph_edit, now=101.0)
    edits = tracker.drain_human_edits()
    assert len(edits) == 1
    assert edits[0]["name"] == "Cube"


def test_header_and_panel_draw_show_expected_buttons():
    ctx, sc, _win, _orig = _make_context()

    layout_off = _FakeLayout()
    observe.draw_observe_header(types.SimpleNamespace(layout=layout_off), ctx)
    ops_off = _collect_ops(layout_off)
    assert [op[0] for op in ops_off] == ["dshbb.toggle_observe_mode"]

    sc.dshbb_observe_mode = True
    layout_on = _FakeLayout()
    observe.draw_observe_header(types.SimpleNamespace(layout=layout_on), ctx)
    ops_on = _collect_ops(layout_on)
    assert [op[0] for op in ops_on] == [
        "dshbb.send_selection_to_dsh",
        "dshbb.observe_takeover",
        "dshbb.toggle_observe_mode",
    ]

    panel_layout = _FakeLayout()
    panels_index.DSHBB_PT_Panel._draw_observe_box(panel_layout, sc)
    panel_ops = _collect_ops(panel_layout)
    assert [op[0] for op in panel_ops] == [
        "dshbb.send_selection_to_dsh",
        "dshbb.observe_takeover",
        "dshbb.toggle_observe_mode",
    ]


def test_register_unregister_roundtrip_leaves_zero_observe_residue(monkeypatch):
    ctx, sc, _win, _orig = _make_context()
    monkeypatch.setattr(bpy, "context", ctx)
    bpy.utils.registered.clear()
    bpy.types.VIEW3D_HT_header._draw_funcs.clear()

    registration.register()
    assert bpy.types.Scene.dshbb_observe_mode is not None
    assert bpy.types.Scene.dshbb_observe_prev_layer is not None
    assert observe.draw_observe_header in bpy.types.VIEW3D_HT_header._draw_funcs
    assert len(observe._addon_keymaps) == len(observe.OBSERVE_BLOCKED_KEYS)

    # Even if observe mode was active at unregister time, cleanup must exit cleanly.
    observe.enter_observe_mode(ctx)
    assert sc.dshbb_observe_mode is True

    registration.unregister()
    assert sc.dshbb_observe_mode is False
    assert bpy.utils.registered == []
    assert bpy.types.VIEW3D_HT_header._draw_funcs == []
    assert observe._addon_keymaps == []
    assert not hasattr(bpy.types.Scene, "dshbb_observe_mode")
    assert not hasattr(bpy.types.Scene, "dshbb_observe_prev_layer")
