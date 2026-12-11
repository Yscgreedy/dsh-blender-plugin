"""Unit checks for the viewport presence snapshot (no real GPU or window)."""

from __future__ import annotations

import importlib
import json
import sys
import types

import bpy_stub

bpy_stub.install()

presence_draw = importlib.import_module("extension.dsh_blender_bridge.presence_draw")


def tearDown_function():
    presence_draw.clear_presence()


def test_snapshot_round_trip():
    presence_draw.set_presence(
        {
            "instanceId": "inst-1",
            "paused": True,
            "agents": [{"displayName": "agent-main", "color": "#4C8DFF"}],
        }
    )
    assert presence_draw.get_presence() == {
        "agents": [{"displayName": "agent-main", "color": "#4C8DFF"}],
        "paused": True,
    }
    tearDown_function()


def test_accepts_json_and_caps_agents():
    agents = [{"displayName": "agent-" + str(index)} for index in range(9)]
    presence_draw.set_presence(json.dumps({"agents": agents, "paused": False}))
    assert len(presence_draw.get_presence()["agents"]) == 8
    tearDown_function()


def test_invalid_payload_keeps_the_empty_snapshot():
    for payload in ("not-json", None, 42, {"agents": "nope"}):
        presence_draw.set_presence(payload)
        assert presence_draw.get_presence() == {"agents": [], "paused": False}
    tearDown_function()


def test_clear_presence_removes_the_snapshot():
    presence_draw.set_presence({"agents": [{"displayName": "agent-main"}]})
    presence_draw.clear_presence()
    assert presence_draw.get_presence() == {"agents": [], "paused": False}


def test_no_draw_handlers_without_a_view3d_type():
    presence_draw.set_presence({"agents": [{"displayName": "agent-main"}]})
    assert presence_draw._HANDLES == []
    tearDown_function()


def test_draw_view_caches_shader_and_batches_lines_by_color(monkeypatch):
    counts = {"from_builtin": 0, "bind": 0, "vert_buf": 0, "batch": 0, "draw": 0}
    drawn = []

    class FakeShader:
        def __init__(self):
            self.last_color = None

        def bind(self):
            counts["bind"] += 1

        def uniform_float(self, name, value):
            assert name == "color"
            self.last_color = value

    class FakeVertBuf:
        def __init__(self, len, format):
            counts["vert_buf"] += 1
            self.length = len
            self.format = format
            self.vertices = []

        def attr_fill(self, index, vertices):
            assert index == 0
            self.vertices = list(vertices)

    class FakeBatch:
        def __init__(self, type, buf):
            counts["batch"] += 1
            assert type == "LINES"
            self.buf = buf

        def draw(self, shader):
            counts["draw"] += 1
            drawn.append((shader.last_color, len(self.buf.vertices)))

    class FakeVec:
        def __init__(self, coords):
            self.x, self.y, self.z = (float(coords[0]), float(coords[1]), float(coords[2]))

        def __add__(self, other):
            return FakeVec((self.x + other.x, self.y + other.y, self.z + other.z))

    class FakeIdentity:
        def __matmul__(self, vec):
            return vec

    class FakeMesh:
        type = "MESH"
        matrix_world = FakeIdentity()
        bound_box = [
            (0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0),
            (0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1),
        ]

    fake_gpu = types.ModuleType("gpu")
    fake_gpu_types = types.ModuleType("gpu.types")
    fake_gpu_types.GPUBatch = FakeBatch
    fake_gpu_types.GPUVertBuf = FakeVertBuf

    class FakeShaderAPI:
        @staticmethod
        def from_builtin(name):
            assert name == "UNIFORM_COLOR"
            counts["from_builtin"] += 1
            return FakeShader()

    fake_gpu.shader = FakeShaderAPI
    fake_gpu.types = fake_gpu_types

    monkeypatch.setitem(sys.modules, "gpu", fake_gpu)
    monkeypatch.setitem(sys.modules, "gpu.types", fake_gpu_types)
    monkeypatch.setattr(presence_draw, "Vector", FakeVec)
    monkeypatch.setattr(presence_draw, "_rotation", lambda view: FakeIdentity())
    monkeypatch.setattr(
        presence_draw.bpy.context,
        "space_data",
        types.SimpleNamespace(type="VIEW_3D"),
        raising=False,
    )
    monkeypatch.setattr(
        presence_draw.bpy.data,
        "objects",
        {"CubeA": FakeMesh(), "CubeB": FakeMesh(), "CubeC": FakeMesh()},
        raising=False,
    )

    presence_draw.set_presence(
        {
            "agents": [
                {
                    "displayName": "agent-1",
                    "color": "#FF0000",
                    "view": {"from": [0, 0, 0], "lookAt": [0, 1, 0]},
                    "selected": ["scene:CubeA:uid1", "scene:CubeB:uid2"],
                },
                {
                    "displayName": "agent-2",
                    "color": "#FF0000",
                    "view": {"from": [1, 0, 0], "lookAt": [1, 1, 0]},
                    "selected": ["scene:CubeC:uid3"],
                },
                {
                    "displayName": "agent-3",
                    "color": "#00FF00",
                    "view": {"from": [2, 0, 0], "lookAt": [2, 1, 0], "viewpoint": "viewport"},
                    "selected": ["scene:CubeA:uid4"],
                },
            ]
        }
    )

    try:
        # Render two consecutive frames: shader lookup happens once across frames,
        # and each frame emits 1 bind + 1 batch per distinct color (2 colors total).
        presence_draw._draw_view()
        presence_draw._draw_view()

        assert counts["from_builtin"] == 1
        assert counts["bind"] == 2
        assert counts["vert_buf"] == 4
        assert counts["batch"] == 4
        assert counts["draw"] == 4
        # Per frame: red has 2 frusta (2*16) + 3 boxes (3*24) = 104 vertices;
        # green has 0 frusta (viewport) + 1 box (24) = 24 vertices.
        assert drawn[:2] == [((1.0, 0.0, 0.0, 1.0), 104), ((0.0, 1.0, 0.0, 1.0), 24)]
        assert drawn[2:] == drawn[:2]
    finally:
        tearDown_function()
        assert presence_draw._SHADER_CACHE == {"module": None, "shader": None}
