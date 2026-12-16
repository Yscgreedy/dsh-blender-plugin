"""Unit checks for selection/collection payload building and posting (selection.py)."""

from __future__ import annotations

import importlib
from types import SimpleNamespace

import bpy_stub

bpy = bpy_stub.install()

selection_caps = importlib.import_module("extension.dsh_blender_bridge.selection.caps")
selection = importlib.import_module("extension.dsh_blender_bridge.commands.selection")


def _mesh(name, collections=("SetA",), dimensions=(1.0, 2.0, 3.0)):
    return SimpleNamespace(
        name=name,
        type="MESH",
        dimensions=SimpleNamespace(x=dimensions[0], y=dimensions[1], z=dimensions[2]),
        users_collection=[SimpleNamespace(name=value) for value in collections],
        location=SimpleNamespace(x=0.0, y=0.0, z=0.0),
        rotation_euler=SimpleNamespace(x=0.0, y=0.0, z=0.0),
        scale=SimpleNamespace(x=1.0, y=1.0, z=1.0),
    )


def _reset_scene():
    bpy.context.selected_objects = []
    bpy.context.active_object = None
    bpy.context.mode = "OBJECT"
    bpy.context.scene.name = "Scene"
    bpy.data.filepath = ""
    bpy.data.collections = {}


class _CollectionMap(dict):
    """dict lookups plus Blender-style iteration over the collection values."""

    def __iter__(self):
        return iter(self.values())


class _BoomDimensions(SimpleNamespace):
    @property
    def dimensions(self):
        raise RuntimeError("no dimensions")


def test_selection_payload_shape_caps_and_collection_summary():
    objects = [_mesh(f"Obj{i:03d}", ("SetA", "SetB") if i % 2 else ("SetA",)) for i in range(60)]
    bpy.context.selected_objects = objects
    bpy.context.active_object = objects[0]
    bpy.context.mode = "OBJECT"
    bpy.context.scene.name = "Scene"
    bpy.data.filepath = "/tmp/scene.blend"
    try:
        payload = selection.build_selection_payload(include_current_command=False)
        assert payload["v"] == 1
        assert payload["source"] == "blender-addon"
        assert isinstance(payload["sent_at"], int)
        body = payload["selection"]
        assert body["kind"] == "objects"
        assert body["count"] == 60
        assert len(body["names"]) == 60
        assert body["truncated"] is False
        assert body["active"] == "Obj000"
        assert body["mode"] == "OBJECT"
        assert len(body["objects"]) == selection_caps.SELECTION_PAYLOAD_OBJECTS == 50
        assert body["objects"][0] == {
            "name": "Obj000", "type": "MESH", "dimensions_mm": [1000.0, 2000.0, 3000.0],
        }
        assert body["collections"][0] == {"name": "SetA", "count": 60}
        assert "sub" not in body
        assert payload["scene"] == {"name": "Scene", "file": "scene.blend"}
        assert payload["activity"]["source"] == "addon"
    finally:
        _reset_scene()


def test_selection_dimensions_follow_current_scene_units(monkeypatch):
    obj = _mesh("Part", dimensions=(2.0, 4.0, 6.0))
    units = SimpleNamespace(scale_length=0.001)
    monkeypatch.setattr(bpy.context.scene, "unit_settings", units, raising=False)
    bpy.context.selected_objects = [obj]
    bpy.context.active_object = obj
    try:
        payload = selection.build_selection_payload()
        assert payload["selection"]["objects"][0]["dimensions_mm"] == [2.0, 4.0, 6.0]

        units.scale_length = 0.01
        query = selection.SelectionCommands().get_selection()
        assert query["objects"][0]["dimensions_mm"] == [20.0, 40.0, 60.0]
    finally:
        _reset_scene()


def test_selection_payload_caps_names_and_marks_truncation():
    objects = [_mesh(f"Obj{i:03d}") for i in range(250)]
    bpy.context.selected_objects = objects
    bpy.context.active_object = objects[249]
    try:
        body = selection.build_selection_payload(include_current_command=False)["selection"]
        assert body["count"] == 250
        assert len(body["names"]) == selection_caps.SELECTION_PAYLOAD_NAMES == 200
        assert body["truncated"] is True
        assert body["active"] == "Obj249"
    finally:
        _reset_scene()


def test_empty_selection_payload_is_well_formed():
    _reset_scene()
    body = selection.build_selection_payload(include_current_command=False)["selection"]
    assert body == {
        "kind": "objects", "count": 0, "names": [], "truncated": False,
        "active": None, "mode": "OBJECT", "objects": [], "collections": [],
    }


def test_missing_dimensions_are_omitted_not_faked():
    broken = _BoomDimensions(name="Broken", type="MESH", users_collection=[])
    bpy.context.selected_objects = [broken]
    try:
        body = selection.build_selection_payload(include_current_command=False)["selection"]
        assert body["objects"] == [{"name": "Broken", "type": "MESH"}]
    finally:
        _reset_scene()


def test_sub_selection_is_attached_when_present(monkeypatch):
    _reset_scene()
    sub = {"type": "MESH", "counts": {"vertices": 1}, "indices": {"vertices": [0]},
           "truncated": False}
    monkeypatch.setattr(selection, "read_sub_selection", lambda: sub)
    payload = selection.build_selection_payload(include_current_command=False)
    assert payload["selection"]["sub"] == sub


def test_best_collection_for_selection_and_mode_update():
    first = _mesh("A", ("Rig",))
    second = _mesh("B", ("Rig", "Set"))
    bpy.context.selected_objects = [first, second]
    rig = SimpleNamespace(name="Rig")
    other = SimpleNamespace(name="Set")
    bpy.data.collections = {"Rig": rig, "Set": other}
    try:
        assert selection.best_collection_for_selection() is rig

        scene = SimpleNamespace(dshbb_selection_mode="MULTI", dshbb_collection_target=None)
        selection.on_selection_mode_update(scene, bpy.context)
        assert scene.dshbb_collection_target is None

        scene = SimpleNamespace(dshbb_selection_mode="COLLECTION", dshbb_collection_target=None)
        selection.on_selection_mode_update(scene, bpy.context)
        assert scene.dshbb_collection_target is rig

        existing = SimpleNamespace(name="Keep")
        scene = SimpleNamespace(dshbb_selection_mode="COLLECTION", dshbb_collection_target=existing)
        selection.on_selection_mode_update(scene, bpy.context)
        assert scene.dshbb_collection_target is existing

        bpy.context.selected_objects = []
        assert selection.best_collection_for_selection() is None
    finally:
        _reset_scene()


def test_build_collections_payload_counts_selected_members():
    a = _mesh("A")
    b = _mesh("B")
    bpy.context.selected_objects = [a]
    parent = SimpleNamespace(name="Root")
    bpy.data.collections = _CollectionMap({
        "Loose": SimpleNamespace(name="Loose", objects=[a, b], parent=None),
        "Nested": SimpleNamespace(name="Nested", objects=[b], parent=parent),
    })
    try:
        payload = selection.build_collections_payload(limit=10)
        assert payload["count"] == 2
        assert payload["returned"] == 2
        rows = {row["name"]: row for row in payload["collections"]}
        assert rows["Loose"]["count"] == 2
        assert rows["Loose"]["selected_count"] == 1
        assert rows["Loose"]["parent"] is None
        assert rows["Nested"]["parent"] == "Root"
        limited = selection.build_collections_payload(limit=1)
        assert limited["count"] == 2 and limited["returned"] == 1
        invalid = selection.build_collections_payload(limit="not-a-number")
        assert invalid["returned"] == 2
    finally:
        _reset_scene()


def test_selection_commands_delegate_with_scene_and_file():
    objects = [_mesh("Cube")]
    bpy.context.selected_objects = objects
    bpy.context.active_object = objects[0]
    bpy.context.scene.name = "Scene"
    bpy.data.filepath = "/tmp/model.blend"
    try:
        commands = selection.SelectionCommands()
        selection_info = commands.get_selection()
        assert selection_info["count"] == 1
        assert selection_info["names"] == ["Cube"]
        assert selection_info["scene"] == "Scene"
        assert selection_info["file"] == "model.blend"
        assert "activity" in selection_info

        listed = commands.get_collections(limit=5)
        assert listed["returned"] <= 5
    finally:
        _reset_scene()
