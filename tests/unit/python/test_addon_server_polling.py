"""Adaptive poll interval and idle housekeeping throttle for the add-on timer.

The main-thread timer (``_drain_command_queue``) used to housekeep on every
tick and always ask Blender to call back in 50 ms. That burned a tick every
50 ms whether or not anything happened. The timer now polls at 10 ms right
after a command and 50 ms otherwise, and housekeeping (project/pause/human-edit
reporting) is throttled to 4 Hz while idle.
"""

from __future__ import annotations

import importlib
import json

import bpy_stub

bpy = bpy_stub.install()

server_module = importlib.import_module("extension.dsh_blender_bridge.server")


def _server(monkeypatch, clock):
    server = server_module.DSHBlenderBridgeServer()
    server.running = True
    monkeypatch.setattr(server_module.time, "monotonic", clock)
    calls = {"project": 0, "tick": 0, "pause": 0, "human": 0}

    def _project():
        calls["project"] += 1
        return ""

    monkeypatch.setattr(server, "_current_project", _project)
    monkeypatch.setattr(server_module, "tick_activity",
                        lambda: calls.__setitem__("tick", calls["tick"] + 1))
    monkeypatch.setattr(server, "_report_pause_change",
                        lambda: calls.__setitem__("pause", calls["pause"] + 1))
    monkeypatch.setattr(server, "_report_human_edits",
                        lambda: calls.__setitem__("human", calls["human"] + 1))
    return server, calls


def _housekeeping(calls):
    return (calls["project"], calls["tick"], calls["pause"], calls["human"])


def test_first_idle_tick_housekeeps_once_then_polls_idle(monkeypatch):
    server, calls = _server(monkeypatch, lambda: 100.0)

    assert server._last_command_at == 0.0
    assert server._last_housekeeping_at == 0.0

    assert server._drain_command_queue() == server_module.POLL_IDLE_SECONDS
    assert _housekeeping(calls) == (1, 1, 1, 1)
    assert server._last_housekeeping_at == 100.0


def test_idle_housekeeping_is_throttled_to_4hz(monkeypatch):
    clock = {"now": 100.0}
    server, calls = _server(monkeypatch, lambda: clock["now"])

    assert server._drain_command_queue() == server_module.POLL_IDLE_SECONDS
    assert _housekeeping(calls) == (1, 1, 1, 1)

    # 100 ms and 200 ms later: no housekeeping, still idle.
    for tick in (100.1, 100.2):
        clock["now"] = tick
        assert server._drain_command_queue() == server_module.POLL_IDLE_SECONDS
        assert _housekeeping(calls) == (1, 1, 1, 1)

    # 250 ms after the last housekeeping: exactly one more round.
    clock["now"] = 100.25
    assert server._drain_command_queue() == server_module.POLL_IDLE_SECONDS
    assert _housekeeping(calls) == (2, 2, 2, 2)
    assert server._last_housekeeping_at == 100.25

    # The clock restarts from that tick: 249 ms later is still skipped.
    clock["now"] = 100.49
    assert server._drain_command_queue() == server_module.POLL_IDLE_SECONDS
    assert _housekeeping(calls) == (2, 2, 2, 2)


def test_drained_command_housekeeps_and_keeps_active_poll_for_the_window(monkeypatch):
    clock = {"now": 100.0}
    server, calls = _server(monkeypatch, lambda: clock["now"])
    sent = []
    server._handle_gateway_message(json.dumps({"type": "ping"}), sent.append)

    assert server._drain_command_queue() == server_module.POLL_ACTIVE_SECONDS
    assert [json.loads(raw)["status"] for raw in sent] == ["success"]
    assert _housekeeping(calls) == (1, 1, 1, 1)
    assert server._last_command_at == 100.0

    # 0.1 s: still inside ACTIVE_WINDOW_SECONDS, housekeeping throttled.
    clock["now"] = 100.1
    assert server._drain_command_queue() == server_module.POLL_ACTIVE_SECONDS
    assert _housekeeping(calls) == (1, 1, 1, 1)

    # 0.4 s: still active; the 250 ms housekeeping window has elapsed.
    clock["now"] = 100.4
    assert server._drain_command_queue() == server_module.POLL_ACTIVE_SECONDS
    assert _housekeeping(calls) == (2, 2, 2, 2)

    # 0.49 s: still active, housekeeping skipped again.
    clock["now"] = 100.49
    assert server._drain_command_queue() == server_module.POLL_ACTIVE_SECONDS
    assert _housekeeping(calls) == (2, 2, 2, 2)

    # 0.5 s with no new command: fall back to the idle interval.
    clock["now"] = 100.5
    assert server._drain_command_queue() == server_module.POLL_IDLE_SECONDS
    assert _housekeeping(calls) == (2, 2, 2, 2)


def test_drained_command_housekeeps_even_inside_the_idle_interval(monkeypatch):
    clock = {"now": 100.0}
    server, calls = _server(monkeypatch, lambda: clock["now"])

    assert server._drain_command_queue() == server_module.POLL_IDLE_SECONDS
    assert _housekeeping(calls) == (1, 1, 1, 1)

    # 50 ms later, still inside the 250 ms housekeeping window, but a command
    # drain always housekeeps so the pause/human-edit state is fresh.
    clock["now"] = 100.05
    server._handle_gateway_message(json.dumps({"type": "ping"}), lambda _text: None)
    assert server._drain_command_queue() == server_module.POLL_ACTIVE_SECONDS
    assert _housekeeping(calls) == (2, 2, 2, 2)


def test_stopped_server_returns_none_without_housekeeping(monkeypatch):
    server, calls = _server(monkeypatch, lambda: 100.0)
    server.running = False

    assert server._drain_command_queue() is None
    assert _housekeeping(calls) == (0, 0, 0, 0)
