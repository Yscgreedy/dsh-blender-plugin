"""Human edit tracking: observation vs data, with the facts that prove it (#27).

Two layers under test:
  * the pure classifiers (no bpy state) — every decision branch is pinned here;
  * the tracker wiring — baseline seeding, observation records, agent-window
    records, membership, caps, and the "no scene scan per tick" guarantee.
"""

from __future__ import annotations

import importlib
import types

import bpy_stub

bpy = bpy_stub.install()

activity = importlib.import_module("extension.dsh_blender_bridge.recorders.activity")
user_edit = importlib.import_module("extension.dsh_blender_bridge.recorders.user_edit")
protocol = importlib.import_module("extension.dsh_blender_bridge.protocol")


class _Object(bpy.types.Object):
    pass


class _Collection(bpy.types.Collection):
    pass


class _Material(bpy.types.Material):
    pass


class _NodeTree(bpy.types.NodeTree):
    pass


class _World(bpy.types.World):
    pass


class _Update:
    def __init__(self, idblock, **flags):
        self.id = idblock
        for flag, value in flags.items():
            setattr(self, flag, value)


class _Depsgraph:
    def __init__(self, *items):
        self.updates = [item if isinstance(item, _Update) else _Update(item) for item in items]


def _named(cls, name, **props):
    block = cls()
    block.name = name
    for key, value in props.items():
        setattr(block, key, value)
    return block


def _baseline(tracker, *blocks):
    """Seed the first baseline: nothing in that batch may become a record."""
    tracker.note_depsgraph(_Depsgraph(*blocks))
    tracker.drain_human_edits()
    tracker.drain_view_observations()


# --- pure classifiers ---------------------------------------------------------


def test_data_flag_names_lists_only_truthy_flags_in_order():
    assert activity.data_flag_names(_Update(_named(_Object, "Cube"))) == []
    assert activity.data_flag_names(
        _Update(_named(_Object, "Cube"), is_updated_geometry=True)
    ) == ["is_updated_geometry"]
    assert activity.data_flag_names(
        _Update(
            _named(_Object, "Cube"),
            is_updated_geometry=True,
            is_updated_transform=True,
            is_updated_shading=True,
        )
    ) == ["is_updated_geometry", "is_updated_transform", "is_updated_shading"]


def test_view_fingerprint_covers_object_and_collection_view_state():
    cube = _named(_Object, "Cube", hide_viewport=False, hide_render=True, display_type="WIRE")
    cube.hide_get = lambda: True
    assert activity.view_fingerprint("object", cube) == {
        "hide_viewport": False,
        "hide_render": True,
        "hide_get": True,
        "display_type": "WIRE",
    }
    collection = _named(_Collection, "COL_A", hide_viewport=True, hide_render=False)
    assert activity.view_fingerprint("collection", collection) == {
        "hide_viewport": True,
        "hide_render": False,
    }


def test_view_fingerprint_survives_a_raising_hide_get():
    cube = _named(_Object, "Cube")

    def boom():
        raise RuntimeError("no view layer")

    cube.hide_get = boom
    assert activity.view_fingerprint("object", cube)["hide_get"] is False


def test_fingerprint_changes_reports_sorted_field_names():
    previous = {"hide_viewport": False, "hide_render": False, "display_type": "TEXTURED"}
    assert activity.fingerprint_changes(None, previous) == []
    assert activity.fingerprint_changes(previous, dict(previous)) == []
    assert activity.fingerprint_changes(
        previous, {"hide_viewport": True, "hide_render": False, "display_type": "WIRE"}
    ) == ["display_type", "hide_viewport"]


def test_scene_fingerprint_named_switches_and_exclusions():
    context = bpy.context
    previous_layer = context.view_layer
    had_camera = hasattr(context.scene, "camera")
    previous_camera = getattr(context.scene, "camera", None)
    camera = _named(_Object, "Camera")
    excluded = types.SimpleNamespace(name="COL_Hidden", exclude=True, children=[])
    visible = types.SimpleNamespace(name="COL_Shown", exclude=False, children=[excluded])
    root = types.SimpleNamespace(name="Root", exclude=False, children=[visible])
    context.view_layer = types.SimpleNamespace(
        name="ViewLayer", objects=previous_layer.objects, layer_collection=root
    )
    context.scene.camera = camera
    try:
        fingerprint = activity.scene_fingerprint()
        assert fingerprint == {
            "camera": "Camera",
            "view_layer": "ViewLayer",
            "excluded": ("COL_Hidden",),
        }
        assert activity.scene_changes(None, fingerprint) == []
        assert activity.scene_changes(
            {"camera": "Camera", "view_layer": "ViewLayer", "excluded": ()}, fingerprint
        ) == ["excluded"]
    finally:
        context.view_layer = previous_layer
        if had_camera:
            context.scene.camera = previous_camera
        else:
            del context.scene.camera


def test_classify_signals_pins_every_branch():
    # no baseline → baseline only (never invents an edit)
    assert activity.classify_signals(False, [], [], []) == ("baseline", "no_baseline")
    # data flags win over every view signal (数据标志优先)
    assert activity.classify_signals(
        True, ["is_updated_transform"], ["hide_render"], ["camera"]
    ) == ("data", "data_flag:is_updated_transform")
    # a truncated snapshot cannot be trusted as an observation
    assert activity.classify_signals(True, [], ["hide_render"], [], truncated=True) == (
        "data",
        "truncated_snapshot",
    )
    assert activity.classify_signals(True, [], ["hide_render"], []) == ("view", "view:hide_render")
    assert activity.classify_signals(True, [], [], ["view_layer"]) == ("view", "scene:view_layer")
    assert activity.classify_signals(True, [], [], []) == ("data", "unexplained")


def test_rotation_slice_is_bounded_and_wraps():
    assert activity.rotation_slice([], 0, 4) == ([], 0)
    assert activity.rotation_slice(["a", "b"], 0, 4) == (["a", "b"], 0)
    assert activity.rotation_slice(["a", "b", "c"], 0, 4, full=True) == (["a", "b", "c"], 0)
    keys = ["a", "b", "c", "d", "e"]
    picked, cursor = activity.rotation_slice(keys, 0, 2)
    assert picked == ["a", "b"] and cursor == 2
    picked, cursor = activity.rotation_slice(keys, 4, 2)
    assert picked == ["e", "a"] and cursor == 1


def test_clamp_names_trims_dedupes_and_caps():
    assert activity.clamp_names([" A ", "A", "", None, "B"]) == ["A", "B"]
    assert activity.clamp_names(["a", "b", "c"], limit=2) == ["a", "b"]
    assert activity.clamp_names([]) == []


def test_membership_cap_comes_from_the_protocol_constant():
    assert activity.MAX_MEMBERS == protocol.HUMAN_EDIT_MEMBER_LIMIT
    collection = _named(_Collection, "COL_A")
    collection.objects = [_named(_Object, "Obj_%03d" % index) for index in range(40)]
    assert len(activity.membership_names("collection", collection)) == protocol.HUMAN_EDIT_MEMBER_LIMIT


# --- tracker wiring -----------------------------------------------------------


def test_first_batch_only_seeds_the_baseline():
    tracker = activity.ActivityTracker()
    cube = _named(_Object, "Cube")
    tracker.note_depsgraph(_Depsgraph(cube))
    # 首批只建基线：既不是人改，也不算观察（首批只建基线）。
    assert tracker.drain_human_edits() == []
    assert tracker.drain_view_observations() == []
    assert tracker.baselined_count == 1
    tracker.note_depsgraph(_Depsgraph(cube))
    assert [(e["kind"], e["name"]) for e in tracker.drain_human_edits()] == [("object", "Cube")]


def test_records_human_object_and_collection_edits_with_revisions():
    tracker = activity.ActivityTracker()
    cube = _named(_Object, "Cube")
    collection = _named(_Collection, "COL_A")
    _baseline(tracker, cube, collection)
    tracker.note_depsgraph(_Depsgraph(cube, collection))
    edits = tracker.drain_human_edits()
    assert [(edit["kind"], edit["name"]) for edit in edits] == [
        ("object", "Cube"),
        ("collection", "COL_A"),
    ]
    assert edits[0]["revision"] < edits[1]["revision"]
    assert edits[0]["origin"] == "human" and edits[0]["approximate"] is False
    assert tracker.drain_human_edits() == []


def test_visibility_toggle_is_an_observation_with_evidence():
    tracker = activity.ActivityTracker()
    cube = _named(_Object, "Cube", hide_render=False)
    _baseline(tracker, cube)
    cube.hide_render = True
    tracker.note_depsgraph(_Depsgraph(cube))
    assert tracker.drain_human_edits() == []
    views = tracker.drain_view_observations()
    assert [(view["kind"], view["name"]) for view in views] == [("object", "Cube")]
    assert views[0]["evidence"]["decision"] == "view"
    assert views[0]["evidence"]["view_signals"] == ["hide_render"]
    assert tracker.observation_count == 1
    assert tracker.human_active() is True
    assert tracker.snapshot()["last_human_kind"] == "view"


def test_data_flag_wins_over_a_simultaneous_visibility_change():
    """数据标志优先：hide + move in one batch is a data edit, never an observation."""
    tracker = activity.ActivityTracker()
    cube = _named(_Object, "Cube", hide_viewport=False)
    _baseline(tracker, cube)
    cube.hide_viewport = True
    tracker.note_depsgraph(_Depsgraph(_Update(cube, is_updated_transform=True)))
    edits = tracker.drain_human_edits()
    assert [edit["name"] for edit in edits] == ["Cube"]
    assert edits[0]["evidence"]["reason"] == "data_flag:is_updated_transform"
    assert tracker.drain_view_observations() == []


def test_geometry_edit_after_a_view_toggle_is_still_recorded():
    tracker = activity.ActivityTracker()
    cube = _named(_Object, "Cube", hide_viewport=False)
    _baseline(tracker, cube)
    cube.hide_viewport = True
    tracker.note_depsgraph(_Depsgraph(cube))
    assert tracker.drain_human_edits() == []
    tracker.note_depsgraph(_Depsgraph(_Update(cube, is_updated_geometry=True)))
    assert [edit["name"] for edit in tracker.drain_human_edits()] == ["Cube"]


def test_view_layer_and_camera_switch_are_observations():
    tracker = activity.ActivityTracker()
    cube = _named(_Object, "Cube")
    camera = _named(_Object, "Camera")
    _baseline(tracker, cube)
    context = bpy.context
    previous_layer = context.view_layer
    had_camera = hasattr(context.scene, "camera")
    previous_camera = getattr(context.scene, "camera", None)
    try:
        context.view_layer = types.SimpleNamespace(name="Layer2", objects=previous_layer.objects)
        tracker.note_depsgraph(_Depsgraph(cube))
        assert tracker.drain_human_edits() == []
        assert tracker.drain_view_observations()[0]["evidence"]["scene_signals"] == ["view_layer"]
        context.scene.camera = camera
        tracker.note_depsgraph(_Depsgraph(camera))
        assert tracker.drain_human_edits() == []
        assert tracker.drain_view_observations()[0]["evidence"]["scene_signals"] == ["camera"]
    finally:
        context.view_layer = previous_layer
        if had_camera:
            context.scene.camera = previous_camera
        else:
            del context.scene.camera


def test_hidden_collection_is_an_observation_but_membership_is_data():
    tracker = activity.ActivityTracker()
    collection = _named(_Collection, "COL_A", hide_viewport=False)
    _baseline(tracker, collection)
    collection.hide_viewport = True
    tracker.note_depsgraph(_Depsgraph(collection))
    assert tracker.drain_human_edits() == []
    assert tracker.drain_view_observations()[0]["evidence"]["view_signals"] == ["hide_viewport"]
    # 成员变化不是观察：把它记成数据改动（否则人把对象搬进集合会被 AI 覆盖）。
    collection.objects = [_named(_Object, "Cube")]
    tracker.note_depsgraph(_Depsgraph(collection))
    assert [edit["name"] for edit in tracker.drain_human_edits()] == ["COL_A"]


def test_post_command_edits_are_immediately_human_no_blind_window():
    tracker = activity.ActivityTracker()
    cube = _named(_Object, "Cube")
    _baseline(tracker, cube)
    # #56: once the agent command exits suppression, immediately following edits
    # must be attributed as human (zero 1.5s blind window).
    tracker.note_agent_end()
    tracker.note_depsgraph(_Depsgraph(_Update(cube, is_updated_geometry=True)))
    edits = tracker.drain_human_edits()
    assert len(edits) == 1
    assert edits[0]["origin"] == "human"
    assert edits[0]["approximate"] is False


def test_tracks_material_nodetree_world_and_object_deletion(monkeypatch):
    tracker = activity.ActivityTracker()
    mat = _named(_Material, "Mat_A")
    tree = _named(_NodeTree, "Shader Nodetree", bl_idname="ShaderNodeTree")
    world = _named(_World, "World")
    cube = _named(_Object, "Cube")
    col = _named(_Collection, "COL_A")
    cube.users_collection = [col]
    objects = {"Cube": cube}
    monkeypatch.setattr(bpy.data, "objects", objects)
    _baseline(tracker, cube)

    tracker.note_depsgraph(
        _Depsgraph(
            _Update(mat, is_updated_shading=True),
            _Update(tree, is_updated_shading=True),
            _Update(world, is_updated_shading=True),
        )
    )
    edits = {(e["kind"], e["name"]): e for e in tracker.drain_human_edits()}
    assert ("material", "Mat_A") in edits
    assert edits[("node_tree", "Shader Nodetree")]["tree_type"] == "ShaderNodeTree"
    assert ("world", "World") in edits

    # Delete Cube from bpy.data.objects and fire a depsgraph update (only Scene updated)
    del objects["Cube"]
    tracker.note_depsgraph(_Depsgraph(_named(bpy.types.Scene, "Scene")))
    deleted = tracker.drain_human_edits()
    assert len(deleted) == 1
    assert deleted[0]["kind"] == "object"
    assert deleted[0]["name"] == "Cube"
    assert deleted[0]["deleted"] is True
    assert deleted[0]["collections"] == ["COL_A"]
    assert deleted[0]["evidence"]["reason"] == "object_deleted"


def test_suppressed_window_records_are_marked_too():
    tracker = activity.ActivityTracker()
    tracker.attach(user_edit.get_edit_recorder())
    cube = _named(_Object, "Cube")
    _baseline(tracker, cube)
    with user_edit.get_edit_recorder().agent_command():
        tracker.note_depsgraph(_Depsgraph(_Update(cube, is_updated_geometry=True)))
    edits = tracker.drain_human_edits()
    assert len(edits) == 1 and edits[0]["origin"] == "agent_window"


def test_truncated_snapshot_is_recorded_as_data_with_a_reason(monkeypatch):
    monkeypatch.setattr(activity, "HUMAN_VIEW_TRACK_MAX", 1)
    tracker = activity.ActivityTracker()
    first = _named(_Object, "First")
    _baseline(tracker, first)
    second = _named(_Object, "Second")
    tracker.note_depsgraph(_Depsgraph(second))
    edits = tracker.drain_human_edits()
    assert [edit["name"] for edit in edits] == ["Second"]
    assert edits[0]["evidence"]["degraded"] == "coverage_truncated"
    assert edits[0]["evidence"]["reason"] == "truncated_snapshot"


def test_tick_never_iterates_the_scene(monkeypatch):
    """不遍历场景：a tick refreshes known id-blocks only — no O(scene) walk."""

    class _NoIteration(dict):
        def __iter__(self):
            raise AssertionError("tick must not iterate bpy.data.objects")

        def keys(self):
            raise AssertionError("tick must not iterate bpy.data.objects")

        def __len__(self):
            raise AssertionError("tick must not measure bpy.data.objects")

    cube = _named(_Object, "Cube")
    monkeypatch.setattr(bpy.data, "objects", _NoIteration({"Cube": cube}))
    monkeypatch.setattr(bpy.data, "collections", _NoIteration({}))
    tracker = activity.ActivityTracker()
    _baseline(tracker, cube)
    tracker.tick(now=10.0, force=True)
    assert tracker._view_state["object:Cube"]["fp"] == activity.view_fingerprint("object", cube)


def test_membership_is_reported_for_touched_blocks_only_when_known():
    tracker = activity.ActivityTracker()
    collection = _named(_Collection, "COL_A")
    cube = _named(_Object, "Cube")
    cube.users_collection = [collection]
    collection.objects = [cube, _named(_Object, "Sphere")]
    _baseline(tracker, cube, collection)
    tracker.note_depsgraph(_Depsgraph(cube, collection))
    edits = {edit["name"]: edit for edit in tracker.drain_human_edits()}
    assert edits["Cube"]["collections"] == ["COL_A"]
    assert edits["COL_A"]["objects"] == ["Cube", "Sphere"]
    lone = _named(_Object, "Lone")
    tracker.note_depsgraph(_Depsgraph(lone))
    assert "collections" not in tracker.drain_human_edits()[0]


def test_unknown_id_blocks_are_ignored():
    tracker = activity.ActivityTracker()
    tracker.note_depsgraph(_Depsgraph(_named(bpy.types.Scene, "Scene")))
    assert tracker.drain_human_edits() == []
    assert tracker.drain_view_observations() == []


def test_agent_commands_do_not_count_as_human_presence():
    tracker = activity.ActivityTracker()
    tracker.attach(user_edit.get_edit_recorder())
    with user_edit.get_edit_recorder().agent_command():
        assert tracker.agent_depth == 1
        tracker.note_human("undo")
    assert tracker.human_active() is False


def test_the_registered_surface_has_no_viewport_navigation_hook():
    """导航不可观测：viewport orbit/zoom is not observable here — and that is the whole claim.

    Observation in this add-on can only arrive through the three registered
    handlers; there is no draw/navigation callback, so a viewport-only action
    cannot produce a human-edit record either way.
    """
    for handler_list in (
        bpy.app.handlers.undo_post,
        bpy.app.handlers.redo_post,
        bpy.app.handlers.depsgraph_update_post,
    ):
        handler_list.clear()
    activity.register_activity_handlers()
    registered = {
        "undo_post": [handler.__name__ for handler in bpy.app.handlers.undo_post],
        "redo_post": [handler.__name__ for handler in bpy.app.handlers.redo_post],
        "depsgraph_update_post": [
            handler.__name__ for handler in bpy.app.handlers.depsgraph_update_post
        ],
    }
    assert registered == {
        "undo_post": ["_dshbb_activity_undo_post"],
        "redo_post": ["_dshbb_activity_redo_post"],
        "depsgraph_update_post": ["_dshbb_activity_depsgraph_post"],
    }
    source = open(activity.__file__, encoding="utf-8").read()
    assert "draw_handler" not in source
    assert "VIEW3D" not in source
    activity.unregister_activity_handlers()
