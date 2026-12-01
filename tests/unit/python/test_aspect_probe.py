# -*- coding: utf-8 -*-
"""aspect_probe：blender_py 写后审计的采集端（issue #34）。

这里钉三件事：
  1) 每个 aspect 面的 datablock 都有稳定指纹 —— 同一场景连拍两次必须完全相等
     （否则每次 py 调用都会伪造 changed）；
  2) 真正的改动只落在对应路径上（lights:Key 变，别的路径不动）；
  3) 材质复用 state_probe 的 material_sigs，不重复哈希；合成树按拓扑（节点+连线）取指纹。

归属表（哪个 aspect 拥有哪个 datablock）不在 Python 侧：它只在 scopes.ts 的 ASPECTS，
由 TS 的 auditAspectDatablocks 判定。本文件只验证"采集"这一半。
"""
from __future__ import annotations

import sys
import types

from runtime.py.core import kit


class FakeNode:
    def __init__(self, name, bl_idname="ShaderNodeValue", label="", inputs=None):
        self.name = name
        self.bl_idname = bl_idname
        self.label = label
        self.inputs = inputs or []


class FakeSocket:
    def __init__(self, name, default_value):
        self.name = name
        self.default_value = default_value


class FakeNodeTree:
    def __init__(self, nodes=None, links=None):
        self.nodes = nodes or []
        self.links = links or []


class FakeLight:
    def __init__(self, name, energy=100.0, color=(1.0, 1.0, 1.0), node_tree=None):
        self.name = name
        self.type = "POINT"
        self.energy = energy
        self.color = color
        self.use_nodes = node_tree is not None
        self.size = 0.25
        self.shape = "SQUARE"
        self.spot_size = 0.785
        self.spot_blend = 0.15
        self.node_tree = node_tree


class FakeDof:
    def __init__(self):
        self.use_dof = False
        self.focus_distance = 10.0
        self.aperture_fstop = 2.8


class FakeCamera:
    def __init__(self, name, lens=50.0):
        self.name = name
        self.type = "PERSP"
        self.lens = lens
        self.sensor_width = 36.0
        self.sensor_height = 24.0
        self.sensor_fit = "AUTO"
        self.shift_x = 0.0
        self.shift_y = 0.0
        self.clip_start = 0.1
        self.clip_end = 1000.0
        self.ortho_scale = 10.0
        self.dof = FakeDof()


class FakeWorld:
    def __init__(self, name, color=(0.05, 0.05, 0.05), node_tree=None):
        self.name = name
        self.color = color
        self.use_nodes = node_tree is not None
        self.node_tree = node_tree


class FakeUnitSettings:
    def __init__(self):
        self.system = "METRIC"
        self.system_rotation = "DEGREES"
        self.scale_length = 1.0
        self.length_unit = "METERS"


class FakeImageSettings:
    def __init__(self):
        self.file_format = "PNG"
        self.color_mode = "RGBA"
        self.color_depth = "8"


class FakeRender:
    def __init__(self):
        self.engine = "BLENDER_EEVEE_NEXT"
        self.resolution_x = 1920
        self.resolution_y = 1080
        self.resolution_percentage = 100
        self.film_transparent = False
        self.fps = 24
        self.fps_base = 1.0
        self.filepath = "//render/frame_"
        self.use_compositing = True
        self.use_sequencer = False
        self.image_settings = FakeImageSettings()


class FakeScene:
    def __init__(self):
        self.render = FakeRender()
        self.node_tree = FakeNodeTree()
        self.use_nodes = True
        self.compositing_node_group = None
        self.unit_settings = FakeUnitSettings()
        self.gravity = (0.0, 0.0, -9.81)
        self.frame_start = 1
        self.frame_end = 250
        self.frame_current = 1
        self.world = None
        self.camera = None


class FakeData:
    def __init__(self):
        self.lights = [FakeLight("Key"), FakeLight("Fill", energy=40.0)]
        self.cameras = [FakeCamera("Cam")]
        self.worlds = [FakeWorld("World")]
        self.materials = []
        self.objects = []
        self.meshes = []


class FakeContext:
    def __init__(self, scene):
        self.scene = scene


def fake_bpy(scene):
    data = FakeData()
    scene.world = data.worlds[0]
    scene.camera = data.cameras[0]
    mod = types.ModuleType("bpy")
    mod.data = data
    mod.context = FakeContext(scene)
    return mod


def install(monkeypatch, scene):
    mod = fake_bpy(scene)
    monkeypatch.setitem(sys.modules, "bpy", mod)
    return mod


def delta(before, after):
    return sorted(k for k in set(before) | set(after) if before.get(k) != after.get(k))


def test_probe_is_deterministic_and_covers_every_scene_datablock(monkeypatch):
    scene = FakeScene()
    install(monkeypatch, scene)
    first = kit.aspect_probe({})
    second = kit.aspect_probe({})
    assert first == second, "identical scenes must not produce a fake change"
    for key in ("lights:Key", "lights:Fill", "cameras:Cam", "worlds:World"):
        assert key in first
    for key in (
        "scene.render",
        "scene.node_tree",
        "scene.unit_settings",
        "scene.gravity",
        "scene.frame_start",
        "scene.frame_end",
        "scene.frame_current",
        "scene.world",
        "scene.camera",
    ):
        assert key in first


def test_light_energy_change_only_touches_that_light_path(monkeypatch):
    scene = FakeScene()
    mod = install(monkeypatch, scene)
    before = kit.aspect_probe({})
    mod.data.lights[0].energy = 250.0
    after = kit.aspect_probe({})
    assert delta(before, after) == ["lights:Key"]


def test_light_node_tree_topology_is_part_of_the_fingerprint(monkeypatch):
    scene = FakeScene()
    mod = install(monkeypatch, scene)
    before = kit.aspect_probe({})
    tree = FakeNodeTree([FakeNode("Value", inputs=[FakeSocket("Value", 1.0)])])
    mod.data.lights[0].node_tree = tree
    mod.data.lights[0].use_nodes = True
    after = kit.aspect_probe({})
    assert "lights:Key" in delta(before, after)


def test_materials_reuse_state_probe_material_sigs(monkeypatch):
    install(monkeypatch, FakeScene())
    before = kit.aspect_probe({"material_sigs": {"M_A": "aaaa1111"}})
    assert before["materials:M_A"] == "aaaa1111"
    after = kit.aspect_probe({"material_sigs": {"M_A": "bbbb2222", "M_B": "cccc3333"}})
    assert delta(before, after) == ["materials:M_A", "materials:M_B"]


def test_compositor_topology_and_render_settings_are_fingerprinted(monkeypatch):
    scene = FakeScene()
    install(monkeypatch, scene)
    before = kit.aspect_probe({})
    scene.node_tree.nodes.append(FakeNode("Composite", bl_idname="CompositorNodeComposite"))
    scene.render.resolution_x = 960
    scene.unit_settings.scale_length = 0.01
    after = kit.aspect_probe({})
    changed = delta(before, after)
    assert "scene.node_tree" in changed
    assert "scene.render" in changed
    assert "scene.unit_settings" in changed


def test_world_and_active_camera_binding_are_fingerprinted(monkeypatch):
    scene = FakeScene()
    mod = install(monkeypatch, scene)
    before = kit.aspect_probe({})
    mod.data.worlds.append(FakeWorld("Studio"))
    scene.world = mod.data.worlds[-1]
    scene.camera = None
    after = kit.aspect_probe({})
    assert "worlds:Studio" in delta(before, after)
    assert "scene.world" in delta(before, after)
    assert "scene.camera" in delta(before, after)


def test_probe_degrades_to_empty_without_bpy(monkeypatch):
    monkeypatch.setitem(sys.modules, "bpy", None)
    assert kit.aspect_probe({}) == {}
