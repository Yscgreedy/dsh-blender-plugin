"""Human edit tracking: only human-originated depsgraph updates are queued."""

from __future__ import annotations

import importlib
import types

import bpy_stub

bpy = bpy_stub.install()

activity = importlib.import_module("extension.dsh_blender_bridge.recorders.activity")
user_edit = importlib.import_module("extension.dsh_blender_bridge.recorders.user_edit")


class _Object(bpy.types.Object):
    pass




class _Collection(bpy.types.Collection):
    pass


class _Update:
    def __init__(self, idblock, **flags):
        self.id = idblock
        for flag, value in flags.items():
            setattr(self, flag, value)


class _Depsgraph:
    def __init__(self, *items):
        self.updates = [item if isinstance(item, _Update) else _Update(item) for item in items]


def _named(cls, name):
    block = cls()
    block.name = name
    return block


def test_records_human_object_and_collection_edits_with_revisions():
    tracker = activity.ActivityTracker()
    tracker.note_depsgraph(_Depsgraph(_named(_Object, "Cube"), _named(_Collection, "COL_A")))
    edits = tracker.drain_human_edits()
    assert [(edit["kind"], edit["name"]) for edit in edits] == [
        ("object", "Cube"),
        ("collection", "COL_A"),
    ]
    assert edits[0]["revision"] < edits[1]["revision"]
    assert tracker.drain_human_edits() == []


def test_agent_commands_do_not_count_as_human_edits():
    tracker = activity.ActivityTracker()
    tracker.attach(user_edit.get_edit_recorder())
    with user_edit.get_edit_recorder().agent_command():
        tracker.note_depsgraph(_Depsgraph(_named(_Object, "Cube")))
    assert tracker.drain_human_edits() == []


def test_unknown_id_blocks_are_ignored():
    tracker = activity.ActivityTracker()
    tracker.note_depsgraph(_Depsgraph(_named(bpy.types.Scene, "Scene")))
    assert tracker.drain_human_edits() == []


# --- #27: 观察态（可见性 / 视图层 / 活动相机）与实质修改分开记账 -----------------

def _object(name, **props):
    block = _named(_Object, name)
    for key, value in props.items():
        setattr(block, key, value)
    return block


def _data_update(idblock):
    return _Update(idblock, is_updated_geometry=True)


def test_visibility_toggle_is_an_observation_not_a_human_edit():
    tracker = activity.ActivityTracker()
    cube = _object("Cube", hide_render=False)
    # 第一眼是保守判定：没有基线就按实质改动记（与改动前行为一致）。
    tracker.note_depsgraph(_Depsgraph(cube))
    assert [(e["kind"], e["name"]) for e in tracker.drain_human_edits()] == [("object", "Cube")]
    cube.hide_render = True
    tracker.note_depsgraph(_Depsgraph(cube))
    assert tracker.drain_human_edits() == []
    assert tracker.human_active() is True
    assert tracker.snapshot()["last_human_kind"] == "view"
    assert tracker.observation_count == 1


def test_geometry_edit_after_a_view_toggle_is_still_recorded():
    tracker = activity.ActivityTracker()
    cube = _object("Cube", hide_viewport=False)
    tracker.note_depsgraph(_Depsgraph(cube))
    tracker.drain_human_edits()
    cube.hide_viewport = True
    tracker.note_depsgraph(_Depsgraph(cube))
    assert tracker.drain_human_edits() == []
    # 同一对象的实质改动有自己的 depsgraph 更新：可见性不算，几何照样要记。
    tracker.note_depsgraph(_Depsgraph(_data_update(cube)))
    assert [(e["kind"], e["name"]) for e in tracker.drain_human_edits()] == [("object", "Cube")]


def test_view_layer_switch_is_an_observation():
    tracker = activity.ActivityTracker()
    cube = _object("Cube")
    tracker.note_depsgraph(_Depsgraph(cube))
    tracker.drain_human_edits()
    context = bpy.context
    previous = context.view_layer
    context.view_layer = types.SimpleNamespace(name="Layer2", objects=previous.objects)
    try:
        tracker.note_depsgraph(_Depsgraph(cube))
    finally:
        context.view_layer = previous
    assert tracker.drain_human_edits() == []


def test_active_camera_switch_is_an_observation():
    tracker = activity.ActivityTracker()
    camera = _object("Camera")
    scene = bpy.context.scene
    had_camera = hasattr(scene, "camera")
    previous_camera = getattr(scene, "camera", None)
    tracker.note_depsgraph(_Depsgraph(camera))
    tracker.drain_human_edits()
    scene.camera = camera
    try:
        tracker.note_depsgraph(_Depsgraph(camera))
        assert tracker.drain_human_edits() == []
        assert tracker.observation_count >= 1
    finally:
        if had_camera:
            scene.camera = previous_camera
        else:
            del scene.camera


def test_data_flags_without_a_view_change_are_always_recorded():
    tracker = activity.ActivityTracker()
    cube = _object("Cube")
    tracker.note_depsgraph(_Depsgraph(cube))
    tracker.drain_human_edits()
    tracker.note_depsgraph(_Depsgraph(_Update(cube, is_updated_transform=True)))
    assert [e["name"] for e in tracker.drain_human_edits()] == ["Cube"]
    tracker.note_depsgraph(_Depsgraph(_Update(cube, is_updated_shading=True)))
    assert [e["name"] for e in tracker.drain_human_edits()] == ["Cube"]


def test_records_carry_membership_only_when_known():
    tracker = activity.ActivityTracker()
    collection = _named(_Collection, "COL_A")
    cube = _object("Cube")
    cube.users_collection = [collection]
    collection.objects = [cube, _object("Sphere")]
    tracker.note_depsgraph(_Depsgraph(cube, collection))
    edits = {edit["name"]: edit for edit in tracker.drain_human_edits()}
    assert edits["Cube"]["collections"] == ["COL_A"]
    assert edits["COL_A"]["objects"] == ["Cube", "Sphere"]
    lone = _object("Lone")
    tracker.note_depsgraph(_Depsgraph(lone))
    assert "collections" not in tracker.drain_human_edits()[0]


def test_membership_lists_are_capped():
    tracker = activity.ActivityTracker()
    collection = _named(_Collection, "COL_A")
    collection.objects = [_object("Obj_%03d" % index) for index in range(activity.MAX_MEMBERS + 5)]
    tracker.note_depsgraph(_Depsgraph(collection))
    record = tracker.drain_human_edits()[0]
    assert len(record["objects"]) == activity.MAX_MEMBERS
