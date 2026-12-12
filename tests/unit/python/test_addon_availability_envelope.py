"""Every add-on failure answers the availability envelope; success receipts do not.

config/availability.json owns the stage enum and the required fields, and
availability.py is generated from it. server.py must emit that envelope on each
failure path (unknown command, bad params, a handler exception, the pause gate,
the online-access policy, the queue dispatch) while keeping the fields older
clients already read, and each path must pick its own nearest stage instead of
folding every exception into one.
"""

from __future__ import annotations

import importlib
import json

import bpy_stub

bpy = bpy_stub.install()

server_module = importlib.import_module("extension.dsh_blender_bridge.server")
availability = importlib.import_module("extension.dsh_blender_bridge.availability")
schema = importlib.import_module("extension.dsh_blender_bridge.availability_schema")
registry = importlib.import_module("extension.dsh_blender_bridge.command_registry")

ENVELOPE_FIELDS = ("ok", "code", "stage", "root_cause", "fix", "fallback", "evidence")


def _server():
    return server_module.DSHBlenderBridgeServer()


def _assert_envelope(receipt, stage, code):
    """Assert the shared envelope is complete and valid, not just present."""
    assert availability.validate_availability_envelope(receipt) == [], receipt
    assert receipt["ok"] is False
    assert receipt["status"] == "error"
    assert receipt["stage"] == stage, receipt
    assert receipt["code"] == code, receipt
    assert set(schema.AVAILABILITY_REQUIRED_FIELDS) <= set(receipt), receipt
    assert receipt["root_cause"].strip()
    assert receipt["fix"].strip()
    assert receipt["fallback"]["kind"] in schema.AVAILABILITY_FALLBACK_KINDS
    assert receipt["fallback"]["summary"].strip()
    assert receipt["evidence"], "evidence must never be empty"
    assert "result" not in receipt
    assert json.loads(json.dumps(receipt)) == receipt


def test_unknown_command_is_an_addon_failure():
    server = _server()
    out = server.execute_command({"type": "definitely_not_a_command", "params": {}})
    _assert_envelope(out, "addon", "unknown_command")
    assert out["message"] == "Unknown command type: definitely_not_a_command"
    assert out["root_cause"] == out["message"]
    # the command counts stay 23 registered / 24 wire; the envelope reports them
    assert out["evidence"]["registered"] == 23
    assert out["evidence"]["wire"] == 24
    assert out["evidence"]["command"] == "definitely_not_a_command"


def test_gated_command_that_is_off_reports_its_gate(monkeypatch):
    server = _server()
    gate = registry.gate_property(registry.WIRE_SPECS["search_polyhaven_assets"])
    assert gate
    monkeypatch.setattr(bpy.context.scene, gate, False)
    out = server.execute_command(
        {"type": "search_polyhaven_assets", "params": {"asset_type": "models"}})
    _assert_envelope(out, "addon", "unknown_command")
    assert out["evidence"]["gate"] == gate


def test_bad_params_are_reported_as_invalid_params():
    def _strict_handler(name="", depth=0):
        return {"name": name, "depth": depth}

    server = _server()
    server.get_object_info = _strict_handler
    out = server.execute_command(
        {"type": "get_object_info", "params": {"unknown_key": 1}})
    _assert_envelope(out, "addon", "invalid_params")
    assert "unknown_key" in out["message"]
    assert out["evidence"]["params"] == ["unknown_key"]
    assert out["evidence"]["exception"] == "TypeError"

    no_mapping = server.execute_command({"type": "get_object_info", "params": None})
    _assert_envelope(no_mapping, "addon", "invalid_params")
    assert no_mapping["evidence"]["params"] is None


def test_handler_exception_is_a_bpy_failure():
    def _boom(**params):
        raise RuntimeError("bpy.ops.object.mode_set poll() failed")

    server = _server()
    server.get_scene_info = _boom
    out = server.execute_command({"type": "get_scene_info", "params": {}})
    _assert_envelope(out, "bpy", "bpy_error")
    assert out["message"] == "bpy.ops.object.mode_set poll() failed"
    assert out["root_cause"].startswith("get_scene_info raised RuntimeError")
    assert out["evidence"]["exception"] == "RuntimeError"
    assert out["evidence"]["at"].endswith("in _boom")


def test_type_error_raised_inside_the_handler_is_not_a_param_problem():
    def _buggy(**params):
        return len(5)

    server = _server()
    server.get_scene_info = _buggy
    out = server.execute_command({"type": "get_scene_info", "params": {}})
    _assert_envelope(out, "bpy", "bpy_error")
    assert out["evidence"]["exception"] == "TypeError"


def test_pause_gate_is_a_session_failure_and_reads_still_succeed():
    server = _server()
    server.get_scene_info = lambda **params: {"name": "Scene"}
    bpy.context.scene.dshbb_ai_paused = True
    try:
        blocked = server.execute_command({"type": "execute_code", "params": {"code": "1+1"}})
        allowed = server.execute_command({"type": "get_scene_info", "params": {}})
    finally:
        bpy.context.scene.dshbb_ai_paused = False

    _assert_envelope(blocked, "session", "AI_PAUSED")
    assert blocked["error"] == "AI_PAUSED"
    assert "继续 AI 操作" in blocked["message"]
    assert blocked["evidence"]["paused"] is True
    assert allowed == {"status": "success", "result": {"name": "Scene"}}


def test_online_access_policy_is_a_config_failure(monkeypatch):
    server = _server()
    for gate in registry.GATE_PROPERTIES.values():
        monkeypatch.setattr(bpy.context.scene, gate, True)
    monkeypatch.setattr(bpy.app, "online_access", False)

    out = server.execute_command(
        {"type": "search_polyhaven_assets", "params": {"asset_type": "models"}})
    _assert_envelope(out, "config", "network_policy")
    assert "online access" in out["message"].lower()
    assert "Allow Online Access" in out["fix"]
    assert out["evidence"]["online_access"] is False


def test_queue_dispatch_failure_is_a_queue_failure(monkeypatch):
    server = _server()
    sent = []

    def _broken(command):
        raise RuntimeError("drain boundary broke")

    monkeypatch.setattr(server, "execute_command", _broken)
    server.running = True
    try:
        server._handle_gateway_message(
            json.dumps({"type": "ping", "requestId": "req-queue"}), sent.append)
        # A drained command keeps the timer on the fast interval.
        assert server._drain_command_queue() == server_module.POLL_ACTIVE_SECONDS
    finally:
        server.running = False

    receipt = json.loads(sent[0])
    _assert_envelope(receipt, "queue", "queue_dispatch_failure")
    assert receipt["requestId"] == "req-queue"
    assert receipt["evidence"]["requestId"] == "req-queue"


def test_success_receipts_keep_their_shape():
    server = _server()
    pong = server.execute_command({"type": "ping", "params": {}})
    assert pong == {"status": "success", "result": {"pong": True}}
    info = server.execute_command({"type": "get_addon_info", "params": {}})
    assert set(info) == {"status", "result"}
    assert info["result"]["protocol_version"] == 12
    for field in ENVELOPE_FIELDS:
        assert field not in pong, field
        assert field not in info, field


def test_failure_stages_are_not_folded_into_one():
    stages = set()

    server = _server()
    stages.add(server.execute_command({"type": "nope", "params": {}})["stage"])

    def _strict_handler(name=""):
        return {"name": name}

    server.get_object_info = _strict_handler
    stages.add(server.execute_command(
        {"type": "get_object_info", "params": {"extra": 1}})["stage"])

    def _boom(**params):
        raise RuntimeError("boom")

    server.get_scene_info = _boom
    stages.add(server.execute_command({"type": "get_scene_info", "params": {}})["stage"])

    bpy.context.scene.dshbb_ai_paused = True
    try:
        stages.add(server.execute_command({"type": "execute_code", "params": {}})["stage"])
    finally:
        bpy.context.scene.dshbb_ai_paused = False

    assert stages == {"addon", "bpy", "session"}, stages
    assert len(stages) > 1
