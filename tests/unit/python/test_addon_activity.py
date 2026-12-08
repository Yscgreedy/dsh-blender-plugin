"""Unit checks for the human/agent activity state machine (recorders/activity.py)."""

from __future__ import annotations

import importlib
from contextlib import contextmanager
from types import SimpleNamespace

import bpy_stub

bpy = bpy_stub.install()

activity = importlib.import_module("extension.dsh_blender_bridge.recorders.activity")


class _Recorder:
    def __init__(self, suppressed=False, depth=0):
        self._suppressed = suppressed
        self._agent_depth = depth


def _reset_scene():
    bpy.context.selected_objects = []
    bpy.context.active_object = None
    bpy.context.mode = "OBJECT"
    bpy.context.scene.name = "Scene"
    bpy.context.window = None


def _tracker(recorder=None):
    tracker = activity.ActivityTracker()
    if recorder is not None:
        tracker.attach(recorder)
    return tracker


def test_idle_then_human_then_agent_then_both_then_idle():
    _reset_scene()
    tracker = _tracker()
    now = 1000.0

    idle = tracker.snapshot(now=now, include_current_command=False)
    assert idle["state"] == "idle"
    assert idle["human_active"] is False
    assert idle["agent_active"] is False
    assert idle["human_idle_ms"] is None
    assert idle["agent_idle_ms"] is None
    assert idle["windows_ms"] == {"human": 1500, "agent": 1500}
    assert idle["source"] == "addon"
    assert idle["scene"] == "Scene"

    tracker.note_human("test-human", now=now)
    human = tracker.snapshot(now=now + 0.1, include_current_command=False)
    assert human["state"] == "human"
    assert human["human_active"] is True
    assert human["agent_active"] is False
    assert human["last_human_kind"] == "test-human"
    assert human["human_idle_ms"] == 100

    tracker.note_agent_end(now=now + 0.2)
    both = tracker.snapshot(now=now + 0.3, include_current_command=False)
    assert both["state"] == "both"
    assert both["human_active"] is True and both["agent_active"] is True
    assert both["agent_idle_ms"] == 100

    later = tracker.snapshot(now=now + 10.0, include_current_command=False)
    assert later["state"] == "idle"
    assert later["human_active"] is False and later["agent_active"] is False


def test_human_and_agent_windows_expire_at_one_point_five_seconds():
    _reset_scene()
    tracker = _tracker()
    tracker.note_human("human", now=10.0)
    tracker.note_agent_end(now=10.0)
    assert tracker.human_active(now=11.5) is True
    assert tracker.agent_active(now=11.5) is True
    assert tracker.human_active(now=11.51) is False
    assert tracker.agent_active(now=11.51) is False


def test_agent_depth_drives_agent_state_and_query_excludes_itself():
    _reset_scene()
    tracker = _tracker(_Recorder(depth=2))
    now = 500.0
    working = tracker.snapshot(now=now, include_current_command=True)
    assert working["state"] == "agent"
    assert working["agent_active"] is True
    assert working["agent_depth"] == 2

    query = tracker.snapshot(now=now, include_current_command=False)
    assert query["agent_depth"] == 1
    assert query["state"] == "agent"

    single = _tracker(_Recorder(depth=1))
    excluded = single.snapshot(now=now, include_current_command=False)
    assert excluded["agent_depth"] == 0
    assert excluded["state"] == "idle"


def test_suppressed_recorder_blocks_human_attribution():
    _reset_scene()
    tracker = _tracker(_Recorder(suppressed=True, depth=1))
    tracker.note_human("while-agent")
    assert tracker.human_active() is False
    assert tracker.agent_active() is True


def test_modal_operators_mark_the_human_as_active():
    _reset_scene()
    operation = SimpleNamespace(bl_idname="transform.translate")
    bpy.context.window = SimpleNamespace(modal_operators=[operation, SimpleNamespace(name="unnamed")])
    try:
        tracker = _tracker()
        snapshot = tracker.snapshot(now=20.0, include_current_command=False)
        assert snapshot["modal_operators"] == ["transform.translate", "unnamed"]
        assert snapshot["human_active"] is True

        bpy.context.window = SimpleNamespace(modal_operators=[
            SimpleNamespace(bl_idname="modal_%d" % index) for index in range(12)
        ])
        capped = tracker.snapshot(now=21.0, include_current_command=False)
        assert len(capped["modal_operators"]) == activity.MAX_MODAL_OPERATORS == 8
    finally:
        _reset_scene()


def test_tick_is_throttled_unless_forced():
    _reset_scene()
    tracker = _tracker()
    first = tracker.tick(now=100.0)
    assert first["count"] == 0
    stale = tracker.tick(now=100.1)
    assert stale is tracker._selection

    bpy.context.selected_objects = [SimpleNamespace(name="Cube")]
    refreshed = tracker.tick(now=100.1, force=True)
    assert refreshed["count"] == 1
    assert refreshed["names"] == ["Cube"]


def test_selection_change_is_attributed_to_the_human():
    _reset_scene()
    tracker = _tracker()
    tracker.tick(now=1.0, force=True)
    bpy.context.selected_objects = [SimpleNamespace(name="Cube")]
    tracker.tick(now=2.0, force=True)
    assert tracker._last_human_kind == "selection"
    assert tracker.human_active(now=2.1) is True


def test_selection_change_after_agent_command_is_not_human():
    _reset_scene()
    tracker = _tracker()
    tracker.tick(now=1.0, force=True)
    tracker.note_agent_end(now=1.1)
    bpy.context.selected_objects = [SimpleNamespace(name="Cube")]
    tracker.tick(now=1.2, force=True)
    assert tracker._last_human_kind is None


def test_selection_snapshot_caps_names_and_marks_truncation():
    _reset_scene()
    objects = [SimpleNamespace(name="Obj%03d" % index) for index in range(20)]
    bpy.context.selected_objects = objects
    tracker = _tracker()
    snapshot = tracker.snapshot(now=3.0, include_current_command=False)
    selection = snapshot["selection"]
    assert selection["count"] == 20
    assert len(selection["names"]) == activity.SELECTION_ACTIVITY_NAMES == 8
    assert selection["truncated"] is True
    assert snapshot["mode"] == "OBJECT"


def test_activity_handlers_register_once_and_unregister_cleanly():
    for handler_list in (bpy.app.handlers.undo_post, bpy.app.handlers.redo_post,
                         bpy.app.handlers.depsgraph_update_post):
        handler_list[:] = []
    try:
        activity.register_activity_handlers()
        activity.register_activity_handlers()
        assert bpy.app.handlers.undo_post == [activity._dshbb_activity_undo_post]
        assert bpy.app.handlers.redo_post == [activity._dshbb_activity_redo_post]
        assert bpy.app.handlers.depsgraph_update_post == [activity._dshbb_activity_depsgraph_post]
        activity.unregister_activity_handlers()
        activity.unregister_activity_handlers()
        assert bpy.app.handlers.undo_post == []
        assert bpy.app.handlers.redo_post == []
        assert bpy.app.handlers.depsgraph_update_post == []
    finally:
        for handler_list in (bpy.app.handlers.undo_post, bpy.app.handlers.redo_post,
                             bpy.app.handlers.depsgraph_update_post):
            handler_list[:] = []


def test_undo_and_redo_handlers_note_the_human():
    _reset_scene()
    tracker = activity.get_activity_tracker()
    previous_kind = tracker._last_human_kind
    try:
        activity._dshbb_activity_undo_post(None)
        assert tracker._last_human_kind == "undo"
        activity._dshbb_activity_redo_post(None)
        assert tracker._last_human_kind == "redo"
    finally:
        tracker._last_human_kind = previous_kind

# ---------------------------------------------------------------------------
# Issue #74: the depsgraph hot path. A transform drag fires hundreds of
# depsgraph_update_post calls; each one used to (a) sweep every known object for
# deletions, (b) run the up-to-256-node excluded-layer BFS, and (c) re-read
# users_collection for objects it already knew. All three are throttled below —
# without re-opening the #56 zero-blind-window guarantee.
# ---------------------------------------------------------------------------

signals = importlib.import_module("extension.dsh_blender_bridge.recorders.signals")


class _Update:
    def __init__(self, idblock, **flags):
        self.id = idblock
        for flag, value in flags.items():
            setattr(self, flag, value)


class _Depsgraph:
    def __init__(self, *items):
        self.updates = [item if isinstance(item, _Update) else _Update(item) for item in items]


class _CountingObject(bpy.types.Object):
    """Object double that counts the expensive membership read (users_collection)."""

    def __init__(self, name):
        self.name = name
        self.collections = []
        self.collection_reads = 0

    @property
    def users_collection(self):
        self.collection_reads += 1
        return self.collections


class _CountingTable(dict):
    """bpy.data.objects double that counts the O(1) name lookups."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.gets = 0

    def get(self, key, default=None):
        self.gets += 1
        return super().get(key, default)


def _named(cls, name, **props):
    block = cls()
    block.name = name
    for key, value in props.items():
        setattr(block, key, value)
    return block


@contextmanager
def _layer_collection_ctx(view_layer_name="ViewLayer"):
    """Install a view layer that actually owns a layer-collection tree."""
    context = bpy.context
    previous = context.view_layer
    root = SimpleNamespace(name="Root", exclude=False, children=[])
    context.view_layer = SimpleNamespace(
        name=view_layer_name, objects=previous.objects, layer_collection=root
    )
    try:
        yield root
    finally:
        context.view_layer = previous


def _layer_scans(monkeypatch):
    """Count the up-to-256-node excluded-layer BFS."""
    scans = []
    original = signals._layer_excluded_names

    def counted(layer_collection):
        scans.append(layer_collection)
        return original(layer_collection)

    monkeypatch.setattr(signals, "_layer_excluded_names", counted)
    return scans


def _count_deleted_scans(tracker):
    calls = []
    original = tracker.detect_deleted_objects

    def counted(now=None):
        calls.append(now)
        return original(now)

    tracker.detect_deleted_objects = counted
    return calls


def test_repeated_transform_updates_stay_off_the_expensive_paths(monkeypatch):
    _reset_scene()
    cube = _CountingObject("Cube")
    objects = _CountingTable({"Cube": cube})
    monkeypatch.setattr(bpy.data, "objects", objects)
    scans = _layer_scans(monkeypatch)
    membership_calls = []
    original_membership = activity.membership_names

    def counted_membership(kind, idblock):
        membership_calls.append(idblock)
        return original_membership(kind, idblock)

    monkeypatch.setattr(activity, "membership_names", counted_membership)

    with _layer_collection_ctx():
        tracker = _tracker()
        tracker.note_depsgraph(_Depsgraph(cube), now=100.0)  # baseline
        tracker.drain_human_edits()
        assert len(scans) == 1  # one full fingerprint for the first baseline

        deleted_scans = _count_deleted_scans(tracker)
        objects.gets = 0
        cube.collection_reads = 0
        membership_calls.clear()
        for _index in range(200):
            tracker.note_depsgraph(_Depsgraph(_Update(cube, is_updated_transform=True)), now=100.0)

        edits = tracker.drain_human_edits()

    # Pending edits are keyed per id-block, so 200 updates leave one record.
    assert len(edits) == 1
    # No known-object sweep: the object count did not shrink.
    assert deleted_scans == []
    # No per-frame layer BFS: camera/view-layer names did not move and the
    # throttle window did not elapse.
    assert len(scans) == 1
    # Exactly one membership read per update (the one the edit record needs) — not
    # two, which is what re-reading users_collection for a known object would add.
    assert len(membership_calls) == 200
    # No O(1) name lookup either: the known-object shortcut answers without bpy.
    assert objects.gets == 0
    assert cube.collection_reads == len(membership_calls)


def test_object_deletion_is_still_detected_on_the_same_update(monkeypatch):
    _reset_scene()
    cube = _CountingObject("Cube")
    cube.collections = [_named(bpy.types.Collection, "COL_A")]
    objects = _CountingTable({"Cube": cube})
    monkeypatch.setattr(bpy.data, "objects", objects)
    tracker = _tracker()
    tracker.note_depsgraph(_Depsgraph(cube), now=10.0)
    tracker.drain_human_edits()

    del objects["Cube"]
    # A batch that only mentions the scene still reports the deletion, on this call.
    tracker.note_depsgraph(_Depsgraph(_named(bpy.types.Scene, "Scene")), now=10.01)
    deleted = tracker.drain_human_edits()
    assert [edit["name"] for edit in deleted] == ["Cube"]
    assert deleted[0]["deleted"] is True
    assert deleted[0]["origin"] == "human"
    assert deleted[0]["evidence"]["reason"] == "object_deleted"
    assert deleted[0]["collections"] == ["COL_A"]


def test_delete_then_add_in_one_batch_is_caught_by_the_periodic_tick(monkeypatch):
    _reset_scene()
    cube = _CountingObject("Cube")
    objects = _CountingTable({"Cube": cube})
    monkeypatch.setattr(bpy.data, "objects", objects)
    tracker = _tracker()
    tracker.note_depsgraph(_Depsgraph(cube), now=20.0)
    tracker.drain_human_edits()

    # The object count is unchanged, so the O(1) shortcut cannot see this batch;
    # the throttled tick (<= ACTIVITY_TICK_MIN_INTERVAL_S) is the safety net.
    del objects["Cube"]
    objects["Sphere"] = _CountingObject("Sphere")
    tracker.note_depsgraph(_Depsgraph(_named(bpy.types.Scene, "Scene")), now=20.05)
    assert tracker.drain_human_edits() == []

    tracker.tick(now=20.0 + activity.ACTIVITY_TICK_MIN_INTERVAL_S + 0.01, force=True)
    deleted = [edit for edit in tracker.drain_human_edits() if edit.get("deleted")]
    assert [edit["name"] for edit in deleted] == ["Cube"]


def test_collection_and_camera_updates_still_rescan_the_scene_fingerprint(monkeypatch):
    _reset_scene()
    cube = _CountingObject("Cube")
    monkeypatch.setattr(bpy.data, "objects", _CountingTable({"Cube": cube}))
    scans = _layer_scans(monkeypatch)
    context = bpy.context
    had_camera = hasattr(context.scene, "camera")
    previous_camera = getattr(context.scene, "camera", None)
    try:
        with _layer_collection_ctx():
            tracker = _tracker()
            tracker.note_depsgraph(_Depsgraph(cube), now=30.0)  # baseline
            tracker.drain_human_edits()
            assert len(scans) == 1

            # A collection update in the batch forces a full fingerprint scan.
            tracker.note_depsgraph(_Depsgraph(_named(bpy.types.Collection, "COL_A")), now=30.0)
            assert len(scans) == 2
            tracker.drain_human_edits()

            # Same timestamp: the throttle window has not elapsed, so no rescan.
            tracker.note_depsgraph(_Depsgraph(cube), now=30.0)
            assert len(scans) == 2
            tracker.drain_human_edits()

            # The throttle window alone forces a rescan, so a layer change we cannot
            # see in O(1) is still re-baselined within one tick interval.
            tracker.note_depsgraph(
                _Depsgraph(cube), now=30.0 + activity.ACTIVITY_TICK_MIN_INTERVAL_S + 0.01
            )
            assert len(scans) == 3
            tracker.drain_human_edits()

            # A camera switch is visible in O(1) and is reported immediately.
            context.scene.camera = _named(bpy.types.Object, "Camera")
            tracker.note_depsgraph(_Depsgraph(cube), now=30.0)
            observations = tracker.drain_view_observations()
            assert observations[0]["evidence"]["scene_signals"] == ["camera"]

            # A view-layer switch is visible in O(1) too.
            context.view_layer = SimpleNamespace(
                name="Layer2", objects=context.view_layer.objects, layer_collection=None
            )
            tracker.note_depsgraph(_Depsgraph(cube), now=30.0)
            observations = tracker.drain_view_observations()
            assert observations[0]["evidence"]["scene_signals"] == ["view_layer"]
    finally:
        if had_camera:
            context.scene.camera = previous_camera
        elif hasattr(context.scene, "camera"):
            del context.scene.camera
