"""#87: an agent command's trailing depsgraph batch is not a human edit.

Field (Case 05 / 06 / 07): after `blender_see(viewpoint="camera")` (temporary
camera + render.opengl) or `asm_export` (exporters evaluate every object) the
next `blender_py` write was refused with `human_modified` although nobody
touched the GUI. Both commands leave geometry/shading depsgraph flags behind,
and Blender dispatches that batch *after* the command returned — i.e. after
agent suppression ended — so the tracker attributed it to the human.

The contract that must survive: a data flag still wins inside a batch (#27), and
an edit delivered after the command is still the human's (#56). Only the batch
the command itself already computed is claimed as agent-window evidence.
"""

from __future__ import annotations

import importlib
import types

import bpy_stub

bpy = bpy_stub.install()

activity = importlib.import_module("extension.dsh_blender_bridge.recorders.activity")
user_edit = importlib.import_module("extension.dsh_blender_bridge.recorders.user_edit")
command_registry = importlib.import_module("extension.dsh_blender_bridge.command_registry")
signals = importlib.import_module("extension.dsh_blender_bridge.recorders.signals")


class _Object(bpy.types.Object):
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
    tracker.note_depsgraph(_Depsgraph(*blocks))
    tracker.drain_human_edits()
    tracker.drain_view_observations()


def _human_edits(tracker):
    return [e for e in tracker.drain_human_edits() if e.get("origin") == "human"]


def _tracker():
    tracker = activity.ActivityTracker()
    # Suppression lives on the shared edit recorder; attach it so agent_command()
    # is what decides the origin (the same wiring the add-on uses).
    tracker.attach(user_edit.get_edit_recorder())
    tracker.drain_human_edits()
    tracker.drain_view_observations()
    return tracker


def _echo_depsgraph(monkeypatch, *items):
    batch = _Depsgraph(*items)
    monkeypatch.setattr(bpy.context, "evaluated_depsgraph_get", lambda: batch, raising=False)
    return batch


def test_the_batch_the_command_computed_is_not_reported_as_human(monkeypatch):
    tracker = _tracker()
    cube = _named(_Object, "Cube")
    _baseline(tracker, cube)

    batch = _echo_depsgraph(monkeypatch, _Update(cube, is_updated_geometry=True))
    with user_edit.get_edit_recorder().agent_command():
        assert tracker.consume_agent_effects(now=100.0) == 1

    # Recorded, but as agent-window evidence (the gateway keeps it visible).
    records = tracker.drain_human_edits()
    assert [r["origin"] for r in records] == ["agent_window"]

    # Blender now dispatches the same evaluation after the command returned.
    tracker.note_depsgraph(batch, now=100.1)
    assert _human_edits(tracker) == []

    # One shot: a second identical delivery is a new fact, never swallowed twice.
    tracker.note_depsgraph(_Depsgraph(_Update(cube, is_updated_geometry=True)), now=100.2)
    assert [e["name"] for e in _human_edits(tracker)] == ["Cube"]


def test_a_real_human_edit_right_after_the_command_still_blocks(monkeypatch):
    tracker = _tracker()
    cube = _named(_Object, "Cube")
    sphere = _named(_Object, "Sphere", hide_viewport=False, hide_render=False, display_type="")
    _baseline(tracker, cube, sphere)

    _echo_depsgraph(monkeypatch, _Update(cube, is_updated_geometry=True))
    with user_edit.get_edit_recorder().agent_command():
        tracker.consume_agent_effects(now=200.0)

    # A different flag set on the same object is a new edit, not the echo.
    tracker.note_depsgraph(_Depsgraph(_Update(cube, is_updated_transform=True)), now=200.1)
    assert [e["name"] for e in _human_edits(tracker)] == ["Cube"]

    # So is a different datablock carrying the same flag.
    tracker.note_depsgraph(_Depsgraph(_Update(sphere, is_updated_geometry=True)), now=200.2)
    assert [e["name"] for e in _human_edits(tracker)] == ["Sphere"]


def test_an_identical_batch_outside_the_echo_window_is_human(monkeypatch):
    tracker = _tracker()
    cube = _named(_Object, "Cube")
    _baseline(tracker, cube)

    _echo_depsgraph(monkeypatch, _Update(cube, is_updated_geometry=True))
    with user_edit.get_edit_recorder().agent_command():
        tracker.consume_agent_effects(now=300.0)

    tracker.note_depsgraph(
        _Depsgraph(_Update(cube, is_updated_geometry=True)),
        now=300.0 + signals.ECHO_WINDOW_S + 1.0,
    )
    assert [e["name"] for e in _human_edits(tracker)] == ["Cube"]


def test_consume_agent_effects_is_a_no_op_without_a_depsgraph(monkeypatch):
    tracker = _tracker()

    def _boom():
        raise RuntimeError("no depsgraph")

    monkeypatch.setattr(bpy.context, "evaluated_depsgraph_get", _boom, raising=False)
    assert tracker.consume_agent_effects() == 0


def test_flush_agent_command_effects_consumes_the_trailing_batch(monkeypatch):
    tracker = activity.get_activity_tracker()
    calls = []
    monkeypatch.setattr(
        tracker, "consume_agent_effects", lambda *a, **k: calls.append(True) or 0, raising=False
    )
    command_registry.flush_agent_command_effects()
    assert calls == [True]


def test_batch_signature_is_order_insensitive_and_flag_complete():
    cube = _named(_Object, "Cube")
    col = _named(bpy.types.Collection, "COL_A")
    left = _Depsgraph(
        _Update(cube, is_updated_geometry=True),
        _Update(col),
    )
    right = _Depsgraph(
        _Update(col),
        _Update(cube, is_updated_geometry=True),
    )
    assert signals.batch_signature(left.updates) == signals.batch_signature(right.updates)
    # An untracked datablock never becomes evidence (Scene is not a tracked kind).
    assert signals.batch_signature([_Update(types.SimpleNamespace(name="Scene"))]) == ()


def test_identical_signature_matching_pins_the_contract():
    cube = _named(_Object, "Cube")
    signature = signals.batch_signature(_Depsgraph(_Update(cube)).updates)
    consumed = (signature, 10.0)
    same = _Depsgraph(_Update(cube)).updates

    # matches() is pure; the tracker clears the remembered echo after the first skip.
    assert signals.echo_matches(consumed, same, 10.1) is True
    assert signals.echo_matches(consumed, same, 10.2) is True
    assert signals.echo_matches(None, same, 10.3) is False
    assert signals.echo_matches((signature, 10.0), same, 10.0 + signals.ECHO_WINDOW_S + 0.1) is False
    assert signals.echo_matches((signature, 10.0), _Depsgraph(_Update(cube, is_updated_shading=True)).updates, 10.1) is False