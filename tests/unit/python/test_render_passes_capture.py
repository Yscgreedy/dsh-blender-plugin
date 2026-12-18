# -*- coding: utf-8 -*-
"""render pass 采集（passes_impl/capture.py）单测：纯函数 + fake bpy 闭环，不启动 Blender。

钉四件事：
  · 纯函数：确定性 object_index 映射 / 原始 EXR 定位 / 原始像素 → 契约数组；
  · 渲染前：启用 view_layer pass 标志、写 capture.json、建 Compositor File Output 接线；
  · 渲染后：把原始 EXR 落成 .npy + sidecar，写 passes-manifest.json，回执不含像素数组；
  · 缺原始文件 / 缺对象映射 → 不编造 manifest（status 非 ok，JS 侧判 degraded）。
"""
import importlib.util
import json
import os
import types
from pathlib import Path

import numpy as np
import pytest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
PASSES_DIR = os.path.join(ROOT, "runtime", "py", "render", "passes_impl")
CAPTURE_PY = os.path.join(PASSES_DIR, "capture.py")


def _load():
    assert os.path.isfile(CAPTURE_PY), "capture 模块不在：%s" % CAPTURE_PY
    spec = importlib.util.spec_from_file_location("dsh_test_render_capture", CAPTURE_PY)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


CAPTURE = _load()


# ────────────────────────────── 纯函数 ──────────────────────────────
def test_assign_index_map_is_deterministic_and_one_based():
    mapping = CAPTURE.assign_index_map(["Sphere", "Cube", "Floor"])
    assert mapping == {"1": "Cube", "2": "Floor", "3": "Sphere"}
    assert list(mapping) == ["1", "2", "3"]


def test_renderable_object_names_filters_hidden_and_non_geometry():
    class Ob:
        def __init__(self, name, kind="MESH", hide_render=False):
            self.name = name
            self.type = kind
            self.hide_render = hide_render

    obs = [
        Ob("Cube"),
        Ob("Hidden", hide_render=True),
        Ob("Camera", kind="CAMERA"),
        Ob("Lamp", kind="LIGHT"),
        Ob("Empty", kind="EMPTY"),
        Ob("Floor"),
    ]
    assert CAPTURE.renderable_object_names(obs) == ["Cube", "Floor"]


def test_find_raw_file_matches_exact_frame_and_ignores_other_frames(tmp_path):
    raw = tmp_path / "raw"
    raw.mkdir()
    for name in (
        "depth_0010.exr",
        "depth_0001.exr",
        "normal_0001depth0001.exr",
        "depth_0001.png",
        "object_index_0001.exr",
    ):
        (raw / name).write_bytes(b"x")
    assert CAPTURE.find_raw_file(str(raw), "depth", 1).endswith("depth_0001.exr")
    assert CAPTURE.find_raw_file(str(raw), "depth", 10).endswith("depth_0010.exr")
    assert CAPTURE.find_raw_file(str(raw), "normal", 1).endswith("normal_0001depth0001.exr")
    assert CAPTURE.find_raw_file(str(raw), "depth", 2) is None
    assert CAPTURE.find_raw_file(str(tmp_path / "missing"), "depth", 1) is None


def test_raw_pixel_converters_flip_to_top_down_and_keep_contract_dtype():
    # Blender pixels 自下而上：第 0 行是画面底部。
    depth = np.array(
        [
            [[2.0, 2.0, 2.0, 1.0], [3.0, 3.0, 3.0, 1.0]],
            [[1.0, 1.0, 1.0, 1.0], [4.0, 4.0, 4.0, 1.0]],
        ],
        dtype=np.float32,
    )
    arr = CAPTURE.to_depth_array(depth)
    assert arr.dtype == np.float32 and arr.shape == (2, 2)
    assert arr.tolist() == [[1.0, 4.0], [2.0, 3.0]]

    normal = np.zeros((2, 2, 4), dtype=np.float32)
    normal[:, :, :3] = np.arange(12, dtype=np.float32).reshape(2, 2, 3)
    n = CAPTURE.to_normal_array(normal)
    assert n.dtype == np.float32 and n.shape == (2, 2, 3)
    # 翻行后第一行来自原始底部行
    assert n[0, 0].tolist() == normal[1, 0, :3].tolist()

    index = np.array(
        [
            [[0.0, 0, 0, 1], [2.0, 0, 0, 1]],
            [[1.0, 0, 0, 1], [3.2, 0, 0, 1]],
        ],
        dtype=np.float32,
    )
    oi = CAPTURE.to_object_index_array(index)
    assert oi.dtype == np.uint32 and oi.shape == (2, 2)
    assert oi.tolist() == [[1, 3], [0, 2]]


def test_depth_scales_ordinary_distances_but_not_fixed_no_hit_markers():
    raw = np.array([[5.0, 23.0, 1e10, np.inf, np.nan]], dtype=np.float32)
    converted = CAPTURE.to_depth_array(raw, 0.001)
    assert converted.dtype == np.float32 and converted.flags.c_contiguous
    np.testing.assert_allclose(converted[0, :3], [0.005, 0.023, 1e10], rtol=1e-6)
    assert np.isposinf(converted[0, 3]) and np.isnan(converted[0, 4])
    assert raw[0, 0] == 5.0


@pytest.mark.parametrize("scale", [None, 0, -1, float("inf"), float("nan")])
def test_invalid_depth_scale_is_not_silently_assumed_to_be_meters(scale):
    with pytest.raises(ValueError, match="depth"):
        CAPTURE.to_depth_array(np.ones((1, 1), dtype=np.float32), scale)


def test_overflow_cannot_emit_depth_as_if_it_were_a_background_pixel():
    with pytest.raises(FloatingPointError):
        CAPTURE.to_depth_array(np.array([[np.finfo(np.float32).max]], dtype=np.float32), 2.0)


def test_finite_range_returns_finite_bounds_and_rejects_non_finite_arrays():
    arr = np.array([1.5, np.inf, -2.0, np.nan], dtype=np.float32)
    assert CAPTURE.finite_range(arr) == [-2.0, 1.5]
    try:
        CAPTURE.finite_range(np.array([np.inf, np.nan], dtype=np.float32))
    except ValueError:
        pass
    else:
        raise AssertionError("全非有限数组没有抛")


# ────────────────────────────── fake bpy 闭环 ──────────────────────────────
class _Socket:
    def __init__(self, name):
        self.name = name


class _OutputItems(list):
    def __init__(self, node):
        super().__init__()
        self._node = node

    def new(self, socket_type, name):
        return self._node._new_item(socket_type, name)


class _Node:
    def __init__(self, kind):
        self.bl_idname = kind
        self.outputs = []
        self.inputs = []
        self.base_path = ""
        self.directory = ""
        self.file_name = ""
        self.file_slots = []
        self.file_output_items = []
        self.format = types.SimpleNamespace(
            file_format="", color_depth="", color_mode="", media_type=""
        )
        self.save_as_render = None
        self.use_file_extension = None
        if kind == "CompositorNodeRLayers":
            self.outputs = [_Socket(n) for n in ("Image", "Depth", "Normal", "Object Index", "NodeGroupOutput")]
        elif kind == "CompositorNodeOutputFile":
            if FAKE["five_x"]:
                self.file_output_items = _OutputItems(self)
                self.inputs = []
            else:
                self.file_slots = [types.SimpleNamespace(
                    path="", use_node_format=True,
                    format=types.SimpleNamespace(file_format="", color_depth="", color_mode=""),
                )]
                self.inputs = [_Socket("Image")]

    def _new_item(self, socket_type, name):
        item = types.SimpleNamespace(name=name, override_node_format=None, save_as_render=None,
                                     format=types.SimpleNamespace())
        self.file_output_items.append(item)
        self.inputs.append(_Socket(name))
        return item


class _Nodes:
    def __init__(self, tree):
        self.tree = tree

    def new(self, kind):
        node = _Node(kind)
        self.tree.created.append((kind, node))
        return node


class _Links:
    def __init__(self):
        self.links = []

    def new(self, source, target):
        self.links.append((source.name, target.name))
        return types.SimpleNamespace(from_socket=source, to_socket=target)


class _Interface:
    def __init__(self):
        self.sockets = []

    def new_socket(self, **kwargs):
        self.sockets.append(kwargs)
        return types.SimpleNamespace(**kwargs)


class _Tree:
    def __init__(self):
        self.nodes = _Nodes(self)
        self.links = _Links()
        self.interface = _Interface()
        self.created = []


class _NodeGroups:
    def __init__(self):
        self.trees = []

    def new(self, name, kind):
        tree = _Tree()
        tree.name = name
        tree.kind = kind
        self.trees.append(tree)
        return tree


class _Obj:
    def __init__(self, name, kind="MESH", hide_render=False):
        self.name = name
        self.type = kind
        self.hide_render = hide_render
        self.pass_index = 0


class _ViewLayer:
    def __init__(self, objects):
        self.name = "ViewLayer"
        self.objects = objects
        self.use_pass_z = False
        self.use_pass_normal = False
        self.use_pass_object_index = False
        self.updated = 0

    def update(self):
        self.updated += 1


class _Image:
    def __init__(self, path):
        self.path = path
        self.size = (2, 2)
        self.channels = 4
        base = os.path.basename(path)
        if base.startswith("depth"):
            data = [[2.0, 2.0, 2.0, 1.0], [3.0, 3.0, 3.0, 1.0],
                    [1.0, 1.0, 1.0, 1.0], [4.0, 4.0, 4.0, 1.0]]
        elif base.startswith("normal"):
            data = np.zeros((4, 4), dtype=np.float32)
            data[:, :3] = np.arange(12, dtype=np.float32).reshape(4, 3)
        else:
            data = [[0.0, 0, 0, 1], [2.0, 0, 0, 1], [1.0, 0, 0, 1], [0.0, 0, 0, 1]]
        self._data = np.array(data, dtype=np.float32).reshape(-1)
        self.pixels = types.SimpleNamespace(
            foreach_get=lambda buf: buf.__setitem__(slice(None), self._data)
        )


class _Images:
    def __init__(self):
        self.loaded = []

    def load(self, path, check_existing=False):
        image = _Image(path)
        self.loaded.append(path)
        return image

    def remove(self, image):
        pass


FAKE = {"five_x": False}


def _fake_bpy(five_x=False, objects=None):
    FAKE["five_x"] = five_x
    obs = objects if objects is not None else [
        _Obj("Sphere"), _Obj("Cube"), _Obj("Hidden", hide_render=True), _Obj("Camera", kind="CAMERA")
    ]
    vl = _ViewLayer(obs)
    tree = _Tree()
    scene = types.SimpleNamespace(
        objects=obs,
        render=types.SimpleNamespace(engine="CYCLES", use_compositing=False),
        unit_settings=types.SimpleNamespace(scale_length=1.0),
        node_tree=tree,
        use_nodes=False,
        frame_current=1,
        compositing_node_group=None,
        view_layers=[vl],
    )
    bpy = types.SimpleNamespace(
        context=types.SimpleNamespace(scene=scene, view_layer=vl),
        data=types.SimpleNamespace(
            images=_Images(), node_groups=_NodeGroups(), filepath=""
        ),
        path=types.SimpleNamespace(),
        app=types.SimpleNamespace(version=(5, 2, 0) if five_x else (4, 2, 0)),
    )
    return bpy, scene, vl, tree


def test_prepare_passes_arms_view_layer_passes_and_writes_capture_state(tmp_path):
    bpy, scene, vl, tree = _fake_bpy()
    CAPTURE._bpy = lambda: bpy
    try:
        out = CAPTURE.prepare_passes(
            {"passes": ["depth", "normal", "object_index"], "outdir": str(tmp_path), "frame": 1}
        )
    finally:
        CAPTURE._bpy = lambda: __import__("bpy")

    assert out["ok"] is True
    assert vl.use_pass_z and vl.use_pass_normal and vl.use_pass_object_index
    # 确定性映射：按名字排序，只收可见可渲染对象（Cube=1, Sphere=2）。
    assert [(ob.name, ob.pass_index) for ob in scene.objects if ob.pass_index] == [
        ("Sphere", 2), ("Cube", 1)
    ]
    directory = Path(out["plan"]).parent
    state_path = directory / "capture.json"
    assert os.path.isfile(state_path)
    with open(state_path, encoding="utf-8") as fh:
        state = json.load(fh)
    assert state["ok"] is True
    assert state["index_map"] == {"1": "Cube", "2": "Sphere"}
    assert set(state["armed"]) == {"depth", "normal", "object_index"}
    assert (directory / "object_index_map.json").is_file()
    # 4.x 路径：每个 pass 一个 File Output 节点，槽路径带 pass 前缀。
    outputs = [n for kind, n in tree.created if kind == "CompositorNodeOutputFile"]
    assert len(outputs) == 3
    assert all(n.base_path.endswith(os.sep) for n in outputs)
    assert scene.render.use_compositing is True


def test_prepare_passes_supports_five_x_compositor_api(tmp_path):
    bpy, scene, vl, tree = _fake_bpy(five_x=True)
    CAPTURE._bpy = lambda: bpy
    try:
        out = CAPTURE.prepare_passes(
            {"passes": ["depth"], "outdir": str(tmp_path), "frame": 1}
        )
    finally:
        CAPTURE._bpy = lambda: __import__("bpy")
    assert out["ok"] is True
    group = scene.compositing_node_group
    assert group is not None
    outputs = [n for kind, n in group.created if kind == "CompositorNodeOutputFile"]
    assert len(outputs) == 1
    fo = outputs[0]
    assert fo.directory
    assert fo.file_name.startswith("depth")
    assert fo.file_output_items and fo.file_output_items[0].name == "depth"
    assert scene.render.use_compositing is True


def test_run_passes_saves_npy_and_summary_without_pixel_arrays(tmp_path):
    bpy, scene, vl, tree = _fake_bpy()
    CAPTURE._bpy = lambda: bpy
    try:
        plan = CAPTURE.prepare_passes(
            {"passes": ["depth", "normal", "object_index"], "outdir": str(tmp_path), "frame": 1}
        )
        raw = Path(plan["plan"]).parent / "raw"
        for name in ("depth_0001.exr", "normal_0001.exr", "object_index_0001.exr"):
            with open(os.path.join(raw, name), "wb") as fh:
                fh.write(b"fake")
        out = CAPTURE.run_passes(
            {"passes": ["depth", "normal", "object_index"], "outdir": str(tmp_path), "frame": 1}
        )
    finally:
        CAPTURE._bpy = lambda: __import__("bpy")

    assert out["ok"] is True
    assert [e["status"] for e in out["passes"]] == ["ok", "ok", "ok"]
    for entry in out["passes"]:
        manifest = entry["manifest"]
        assert tuple(manifest)[:8] == (
            "path", "frame", "resolution", "dtype", "value_range",
            "coord_space", "unit", "object_index_map",
        )
        assert "raster" in manifest and manifest["raster"] is None
        assert os.path.isfile(manifest["path"])
        assert np.load(manifest["path"]).shape[0] == 2
    assert out["passes"][2]["manifest"]["object_index_map"] == {"1": "Cube", "2": "Sphere"}
    assert out["object_index_map"] == {"1": "Cube", "2": "Sphere"}
    assert out["passes"][2]["manifest"]["dtype"] == "uint32"
    assert out["passes"][0]["manifest"]["coord_space"] == "camera"
    assert out["passes"][1]["manifest"]["coord_space"] == "world"
    text = json.dumps(out)
    assert "ndarray" not in text
    assert len(text) < 4000
    summary_path = os.path.join(tmp_path, "passes", "passes-manifest.json")
    assert os.path.isfile(summary_path)
    with open(summary_path, encoding="utf-8") as fh:
        summary = json.load(fh)
    assert [e["name"] for e in summary["passes"]] == ["depth", "normal", "object_index"]
    assert summary["manifest_fields"][0] == "path"
    assert summary["passes"] == out["passes"]
    assert Path(out["summary"]) == Path(plan["plan"]).parent / "passes-manifest.json"
    assert Path(out["summary"]).read_bytes() == Path(summary_path).read_bytes()


def test_run_passes_reports_missing_raw_file_as_skipped_not_ok(tmp_path):
    bpy, scene, vl, tree = _fake_bpy()
    CAPTURE._bpy = lambda: bpy
    try:
        plan = CAPTURE.prepare_passes(
            {"passes": ["depth", "normal"], "outdir": str(tmp_path), "frame": 1}
        )
        raw = Path(plan["plan"]).parent / "raw"
        with open(os.path.join(raw, "depth_0001.exr"), "wb") as fh:
            fh.write(b"fake")
        out = CAPTURE.run_passes(
            {"passes": ["depth", "normal"], "outdir": str(tmp_path), "frame": 1}
        )
    finally:
        CAPTURE._bpy = lambda: __import__("bpy")
    statuses = {e["name"]: e["status"] for e in out["passes"]}
    assert statuses == {"depth": "ok", "normal": "skipped"}
    assert out["passes"][1]["manifest"] is None
    assert "normal" in out["passes"][1]["reason"]


def test_malformed_capture_scale_degrades_only_depth(monkeypatch, tmp_path):
    bpy, scene, _vl, _tree = _fake_bpy()
    monkeypatch.setattr(CAPTURE, "_bpy", lambda: bpy)
    scene.unit_settings.scale_length = 0.0
    spec = {"passes": ["depth", "normal"], "outdir": str(tmp_path), "frame": 1}
    plan = CAPTURE.prepare_passes(spec)
    assert plan["capture"]["armed"] == {"depth": False, "normal": True}
    (Path(plan["plan"]).parent / "raw" / "normal_0001.exr").write_bytes(b"fake")
    result = CAPTURE.run_passes(spec)
    assert [(row["name"], row["status"]) for row in result["passes"]] == [
        ("depth", "skipped"), ("normal", "ok")
    ]
    assert "比例" in result["passes"][0]["reason"]


def test_raw_depth_with_missing_scale_cannot_be_labeled_meters(monkeypatch, tmp_path):
    bpy, _scene, _vl, _tree = _fake_bpy()
    monkeypatch.setattr(CAPTURE, "_bpy", lambda: bpy)
    spec = {"passes": ["depth"], "outdir": str(tmp_path), "frame": 1}
    plan = CAPTURE.prepare_passes(spec)
    assert plan["ok"]
    path = Path(plan["plan"]).parent / "capture.json"
    meta = json.loads(path.read_text(encoding="utf-8"))
    assert meta.pop("depth_meters_per_unit") == 1.0
    path.write_text(json.dumps(meta), encoding="utf-8")
    (path.parent / "raw" / "depth_0001.exr").write_bytes(b"fake")
    entry = CAPTURE.run_passes(spec)["passes"][0]
    assert entry["status"] == "skipped" and entry["manifest"] is None
    assert "重新" in entry["reason"]


@pytest.mark.parametrize("with_broken_capture", [False, True])
def test_missing_or_bad_capture_never_falls_back_to_legacy_sidecar(monkeypatch, tmp_path, with_broken_capture):
    bpy, _scene, _vl, _tree = _fake_bpy()
    monkeypatch.setattr(CAPTURE, "_bpy", lambda: bpy)
    manifest = CAPTURE._manifest()
    prior = manifest.save_pass("depth", np.ones((2, 2), dtype=np.float32), str(tmp_path), 1, value_range=[1, 1])
    old_pixels = Path(prior["path"]).read_bytes()
    spec = {"passes": ["depth"], "outdir": str(tmp_path), "frame": 1}
    if with_broken_capture:
        plan = CAPTURE.prepare_passes(spec)
        (Path(plan["plan"]).parent / "capture.json").write_text("not valid JSON", encoding="utf-8")
    out = CAPTURE.run_passes(spec)
    assert out["capture"]["ok"] is False
    assert out["passes"][0]["status"] == "skipped"
    assert out["passes"][0]["manifest"] is None
    assert Path(prior["path"]).read_bytes() == old_pixels


def test_object_index_without_visible_objects_is_skipped_not_ok(tmp_path):
    bpy, scene, vl, tree = _fake_bpy(objects=[_Obj("Hidden", hide_render=True)])
    CAPTURE._bpy = lambda: bpy
    try:
        plan = CAPTURE.prepare_passes(
            {"passes": ["object_index"], "outdir": str(tmp_path), "frame": 1}
        )
        raw = Path(plan["plan"]).parent / "raw"
        with open(os.path.join(raw, "object_index_0001.exr"), "wb") as fh:
            fh.write(b"fake")
        out = CAPTURE.run_passes(
            {"passes": ["object_index"], "outdir": str(tmp_path), "frame": 1}
        )
    finally:
        CAPTURE._bpy = lambda: __import__("bpy")
    entry = out["passes"][0]
    assert entry["status"] == "skipped"
    assert entry["manifest"] is None
    assert "object_index_map" in entry["reason"]
    assert out["object_index_map"] is None

