"""Main-thread pre-write gate, synchronous depsgraph flush, CAS & GUI undo tests (#56)."""

from __future__ import annotations

import importlib
from types import SimpleNamespace

import bpy_stub

bpy = bpy_stub.install()

activity = importlib.import_module("extension.dsh_blender_bridge.recorders.activity")
user_edit = importlib.import_module("extension.dsh_blender_bridge.recorders.user_edit")
write_guard = importlib.import_module("extension.dsh_blender_bridge.recorders.write_guard")
server_mod = importlib.import_module("extension.dsh_blender_bridge.server")


def _reset_state(monkeypatch):
    bpy.context.window = None
    bpy.context.mode = "OBJECT"
    bpy.context.active_object = None
    bpy.context.scene.dshbb_ai_paused = False
    monkeypatch.setattr(bpy.data, "objects", {})
    tracker = activity.get_activity_tracker()
    tracker._human_edits.clear()
    tracker._known_objects.clear()
    tracker._modal = []
    return tracker


def test_pre_write_gate_blocks_modal_edit_mode_pending_edits_and_cas(monkeypatch):
    tracker = _reset_state(monkeypatch)
    gate = {"enabled": True, "scopes": [{"kind": "object", "value": "Cube"}]}

    # 1. Modal operator active -> human_busy
    bpy.context.window = SimpleNamespace(modal_operators=[SimpleNamespace(bl_idname="transform.translate")])
    blocked_modal = write_guard.evaluate_pre_write_gate(tracker, gate, "execute_code", bpy)
    assert blocked_modal is not None and blocked_modal["code"] == "human_busy"
    bpy.context.window = None

    # 2. Target object in EDIT mode -> human_edit_mode; unrelated scope passes
    cube = SimpleNamespace(name="Cube", type="MESH", mode="EDIT", location=(0, 0, 0))
    monkeypatch.setattr(bpy.data, "objects", {"Cube": cube})
    bpy.context.mode = "EDIT_MESH"
    bpy.context.objects_in_mode = [cube]
    blocked_edit = write_guard.evaluate_pre_write_gate(tracker, gate, "execute_code", bpy)
    assert blocked_edit is not None and blocked_edit["code"] == "human_edit_mode"
    other_gate = {"enabled": True, "scopes": [{"kind": "object", "value": "Sphere"}]}
    assert write_guard.evaluate_pre_write_gate(tracker, other_gate, "execute_code", bpy) is None
    bpy.context.mode = "OBJECT"
    bpy.context.objects_in_mode = []

    # 3. Unreported pending human edit -> flushes via report_cb and blocks with human_modified
    flushed = []
    tracker._record_edit(
        "object:Cube",
        "object",
        "Cube",
        None,
        10.0,
        "human",
        {"decision": "data", "reason": "data_flag:is_updated_transform"},
    )
    blocked_pending = write_guard.evaluate_pre_write_gate(
        tracker, gate, "execute_code", bpy, report_cb=lambda: flushed.append(True)
    )
    assert flushed == [True]
    assert blocked_pending is not None and blocked_pending["code"] == "human_modified"
    tracker._human_edits.clear()

    # 4. CAS fingerprint mismatch -> cas_mismatch
    cas_gate = {
        "enabled": True,
        "scopes": [{"kind": "object", "value": "Cube"}],
        "cas": {"Cube": {"location": [9.0, 0.0, 0.0]}},
    }
    blocked_cas = write_guard.evaluate_pre_write_gate(tracker, cas_gate, "execute_code", bpy)
    assert blocked_cas is not None and blocked_cas["code"] == "cas_mismatch"


def test_push_gui_undo_respects_background_mode_and_errors(monkeypatch):
    calls = []
    monkeypatch.setattr(bpy.ops.ed, "undo_push", lambda message="": calls.append(message), raising=False)

    monkeypatch.setattr(bpy.app, "background", True)
    assert write_guard.push_gui_undo(bpy, "DSH: headless") is False
    assert calls == []

    monkeypatch.setattr(bpy.app, "background", False)
    assert write_guard.push_gui_undo(bpy, "DSH: step1") is True
    assert calls == ["DSH: step1"]

    def _boom(**_kwargs):
        raise RuntimeError("undo stack unavailable")

    monkeypatch.setattr(bpy.ops.ed, "undo_push", _boom, raising=False)
    assert write_guard.push_gui_undo(bpy, "DSH: safe") is False


def test_server_execute_command_flushes_synchronously_and_pushes_gui_undo(monkeypatch):
    tracker = _reset_state(monkeypatch)
    events = []
    monkeypatch.setattr(bpy.app, "background", False)
    monkeypatch.setattr(
        bpy.ops.ed, "undo_push", lambda message="": events.append(("undo", message)), raising=False
    )
    monkeypatch.setattr(
        bpy.context.view_layer,
        "update",
        lambda: events.append(("flush", tracker._suppressed())),
        raising=False,
    )
    srv = server_mod.DSHBlenderBridgeServer(gateway_port=39877)
    res = srv.execute_command(
        {
            "type": "execute_code",
            "params": {"code": "x = 1"},
            "write_guard": {"enabled": True, "scopes": [{"kind": "exclusive"}], "undo_label": "DSH: test"},
        }
    )
    assert res["status"] == "success"
    assert ("undo", "DSH: test") in events
    assert ("flush", True) in events
    assert tracker._suppressed() is False
