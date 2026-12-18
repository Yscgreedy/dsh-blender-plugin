# -*- coding: utf-8 -*-
"""render pass manifest 契约（passes_impl/manifest.py）的纯函数单测：不 import bpy、不建场景。

为什么单测盯着这里：manifest 是"这个 pass 到底能不能用"的唯一证据。字段少写一项、映射写成空表、
或者把像素数组顺手塞进回执，都不会抛异常 —— 现场只会看到"pass 好像有"但下游读不了。
所以这里钉四件事：

  · 八项字段一个不多一个不少，缺一项就抛（绝不补默认值）；
  · object_index 没映射就抛，其余 pass 允许 object_index_map=None；
  · 像素只落 .npy + sidecar，函数返回值/回执里没有数组；
  · 三态所需的原始事实：缺产物 = skipped，坏 manifest = error，未知 pass = error。
"""
import importlib.util
import json
import os

import numpy as np

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
PASSES_DIR = os.path.join(ROOT, "runtime", "py", "render", "passes_impl")
MANIFEST_PY = os.path.join(PASSES_DIR, "manifest.py")

FROZEN_FIELDS = (
    "path",
    "frame",
    "resolution",
    "dtype",
    "value_range",
    "coord_space",
    "unit",
    "object_index_map",
)


def _load():
    """按文件路径加载（与渲染尾段按 __file__ exec 同一手法；pytest 里没有包名）。"""
    assert os.path.isfile(MANIFEST_PY), "manifest 模块不在：%s" % MANIFEST_PY
    spec = importlib.util.spec_from_file_location("dsh_test_render_passes", MANIFEST_PY)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


MANIFEST = _load()


def _depth_array(width=8, height=4):
    return np.linspace(0.1, 12.5, width * height, dtype=np.float32).reshape(height, width)


def _meta(**over):
    meta = {"value_range": [0.1, 12.5]}
    meta.update(over)
    return meta


# ────────────────────────────── 词表与字段冻结 ──────────────────────────────
def test_vocabulary_comes_from_passes_json():
    with open(os.path.join(PASSES_DIR, "passes.json"), encoding="utf-8") as fh:
        canonical = tuple(json.load(fh))
    assert canonical == ("depth", "normal", "object_index")
    assert MANIFEST.PASS_NAMES == canonical


def test_manifest_fields_are_frozen():
    assert MANIFEST.MANIFEST_FIELDS == FROZEN_FIELDS


def test_manifest_for_returns_exactly_the_eight_fields():
    manifest = MANIFEST.manifest_for(
        "depth", "/tmp/passes/depth_0001.npy", 1, [8, 4], value_range=[0.1, 12.5]
    )
    assert tuple(manifest) == FROZEN_FIELDS
    assert manifest["dtype"] == "float32"
    assert manifest["coord_space"] == "camera"
    assert manifest["unit"] == "meter"
    assert manifest["value_range"] == [0.1, 12.5]
    assert manifest["resolution"] == [8, 4]
    assert manifest["object_index_map"] is None


def test_manifest_for_refuses_to_invent_missing_fields():
    cases = [
        (("depth", "", 1, [8, 4]), {}, "path"),
        (("depth", "/tmp/a.npy", -1, [8, 4]), _meta(), "frame"),
        (("depth", "/tmp/a.npy", 1, [0, 4]), _meta(), "resolution"),
        (("depth", "/tmp/a.npy", 1, [8, 4]), _meta(dtype="float64"), "dtype"),
        (("depth", "/tmp/a.npy", 1, [8, 4]), _meta(coord_space="tangent"), "coord_space"),
        (("depth", "/tmp/a.npy", 1, [8, 4]), _meta(unit="pixel"), "unit"),
    ]
    for args, kwargs, needle in cases:
        try:
            MANIFEST.manifest_for(*args, **kwargs)
        except ValueError as exc:
            assert needle in str(exc), (needle, str(exc))
        else:
            raise AssertionError("缺 %s 时没有抛：%r %r" % (needle, args, kwargs))
    # value_range 缺了也不能猜（渲染进程知道自己的范围，这里猜不出来）。
    try:
        MANIFEST.manifest_for("depth", "/tmp/a.npy", 1, [8, 4])
    except ValueError as exc:
        assert "value_range" in str(exc)
    else:
        raise AssertionError("value_range 缺失时没有抛")


def test_object_index_requires_a_map_and_others_do_not():
    try:
        MANIFEST.manifest_for(
            "object_index", "/tmp/oi.npy", 1, [8, 4], value_range=[0, 3], object_index_map={}
        )
    except ValueError as exc:
        assert "object_index_map" in str(exc)
    else:
        raise AssertionError("object_index 空映射时没有抛")

    ok = MANIFEST.manifest_for(
        "object_index",
        "/tmp/oi.npy",
        1,
        [8, 4],
        value_range=[0, 3],
        object_index_map={1: "Cube", "2": "Sphere"},
    )
    assert ok["object_index_map"] == {"1": "Cube", "2": "Sphere"}


def test_normalize_index_map_rejects_half_mappings():
    assert MANIFEST.normalize_index_map(None) is None
    assert MANIFEST.normalize_index_map({"3": "Floor"}) == {"3": "Floor"}
    for bad in ({"x": "Cube"}, {"-1": "Cube"}, {"1": "  "}, ["Cube"]):
        try:
            MANIFEST.normalize_index_map(bad)
        except ValueError:
            continue
        raise AssertionError("坏映射没有抛：%r" % (bad,))


# ────────────────────────────── 落盘：数组只进 .npy ──────────────────────────────
def test_save_pass_writes_pixels_to_disk_and_returns_manifest_only(tmp_path):
    manifest = MANIFEST.save_pass("depth", _depth_array(), str(tmp_path), 1, value_range=[0.1, 12.5])
    assert tuple(manifest) == FROZEN_FIELDS
    assert os.path.isfile(manifest["path"])
    assert manifest["path"].endswith(".npy")
    assert manifest["resolution"] == [8, 4]
    for value in manifest.values():
        assert not isinstance(value, np.ndarray)
    # 像素确实落在磁盘上（回执只是路径）。
    assert np.load(manifest["path"]).shape == (4, 8)
    sidecar = MANIFEST.sidecar_path(manifest["path"])
    assert os.path.isfile(sidecar)
    assert MANIFEST.load_manifest(sidecar) == manifest


def test_load_manifest_refuses_a_sidecar_missing_a_field(tmp_path):
    manifest = MANIFEST.save_pass("depth", _depth_array(), str(tmp_path), 2, value_range=[0, 1])
    sidecar = MANIFEST.sidecar_path(manifest["path"])
    with open(sidecar, encoding="utf-8") as fh:
        raw = json.load(fh)
    raw.pop("unit")
    with open(sidecar, "w", encoding="utf-8") as fh:
        json.dump(raw, fh)
    try:
        MANIFEST.load_manifest(sidecar)
    except ValueError as exc:
        assert "unit" in str(exc)
    else:
        raise AssertionError("sidecar 缺字段时没有抛")


# ────────────────────────────── 采集：status 是真事实 ──────────────────────────────
def test_run_passes_reports_missing_artifacts_as_skipped(tmp_path):
    out = MANIFEST.run_passes({"passes": ["depth", "normal"], "outdir": str(tmp_path), "frame": 1})
    assert out["ok"] is True
    assert out["frame"] == 1
    assert [entry["status"] for entry in out["passes"]] == ["skipped", "skipped"]
    assert out["passes"][0]["manifest"] is None
    assert "manifest" in out["passes"][0]["reason"]


def test_run_passes_folds_saved_manifests_and_the_index_map(tmp_path):
    MANIFEST.save_pass("depth", _depth_array(), str(tmp_path), 1, value_range=[0.1, 12.5])
    MANIFEST.save_pass(
        "object_index",
        np.array([[1, 2], [2, 3]], dtype=np.uint32),
        str(tmp_path),
        1,
        value_range=[0, 3],
        object_index_map={1: "Cube", 2: "Sphere", 3: "Floor"},
    )
    MANIFEST.save_index_map({1: "Cube", 2: "Sphere", 3: "Floor"}, str(tmp_path))

    out = MANIFEST.run_passes(
        {"passes": ["depth", "object_index"], "outdir": str(tmp_path), "frame": 1}
    )
    assert [entry["status"] for entry in out["passes"]] == ["ok", "ok"]
    assert out["object_index_map"] == {"1": "Cube", "2": "Sphere", "3": "Floor"}
    assert out["passes"][0]["manifest"]["dtype"] == "float32"
    # 回执必须能整体 JSON 序列化，且没有把像素数组带出来。
    text = json.dumps(out)
    assert "ndarray" not in text
    assert len(text) < 4000


def test_run_passes_flags_unknown_pass_and_broken_manifest(tmp_path):
    MANIFEST.save_pass("depth", _depth_array(), str(tmp_path), 3, value_range=[0, 1])
    broken = os.path.join(MANIFEST.pass_dir(str(tmp_path)), "normal_0003.json")
    with open(broken, "w", encoding="utf-8") as fh:
        json.dump({"path": "x"}, fh)
    out = MANIFEST.run_passes(
        {"passes": ["depth", "normal", "beauty"], "outdir": str(tmp_path), "frame": 3}
    )
    statuses = {entry["name"]: entry["status"] for entry in out["passes"]}
    assert statuses == {"depth": "ok", "normal": "error", "beauty": "error"}
    assert "未知的 pass" in out["passes"][2]["reason"]


def test_prepare_passes_writes_a_plan_and_rejects_unknown_names(tmp_path):
    plan = MANIFEST.prepare_passes({"passes": ["depth", "normal"], "outdir": str(tmp_path), "frame": 5})
    assert plan["ok"] is True
    assert plan["passes"] == ["depth", "normal"]
    assert os.path.isfile(plan["plan"])
    with open(plan["plan"], encoding="utf-8") as fh:
        written = json.load(fh)
    assert written["frame"] == 5
    assert written["manifest_fields"] == list(FROZEN_FIELDS)

    bad = MANIFEST.prepare_passes({"passes": ["beauty"], "outdir": str(tmp_path), "frame": 5})
    assert bad["ok"] is False
    assert "beauty" in bad["error"]


def test_multiframe_prepare_and_run_passes_checks_every_frame(tmp_path):
    plan = MANIFEST.prepare_passes(
        {"passes": ["depth"], "outdir": str(tmp_path), "frames": [1, 3]}
    )
    assert plan["ok"] is True
    assert plan["frames"] == [1, 3]
    # 只落盘第 3 帧、缺第 1/2 帧 → 不能判 ok
    MANIFEST.save_pass("depth", _depth_array(), str(tmp_path), 3, value_range=[0.1, 12.5])
    partial = MANIFEST.run_passes({"passes": ["depth"], "outdir": str(tmp_path), "frames": [1, 3]})
    assert partial["frames"] == [1, 3]
    assert partial["passes"][0]["status"] == "skipped"
    assert "0001" in partial["passes"][0]["reason"]
    # 补齐第 1/2 帧 → 整段 ok
    MANIFEST.save_pass("depth", _depth_array(), str(tmp_path), 1, value_range=[0.1, 12.5])
    MANIFEST.save_pass("depth", _depth_array(), str(tmp_path), 2, value_range=[0.1, 12.5])
    full = MANIFEST.run_passes({"passes": ["depth"], "outdir": str(tmp_path), "frames": [1, 3]})
    assert full["passes"][0]["status"] == "ok"
    assert full["passes"][0]["manifest"]["frame"] == 3


def test_optional_raster_roundtrips_and_invalid_metadata_fails_closed(tmp_path):
    raster = {"full_resolution": [16, 12], "origin": [4, 6]}
    array = _depth_array()
    known = MANIFEST.save_pass("depth", array, str(tmp_path), 1, raster=raster, **_meta())
    assert known["raster"] == raster
    assert MANIFEST.load_manifest(MANIFEST.sidecar_path(known["path"])) == known
    unknown = MANIFEST.save_pass("depth", array, str(tmp_path), 2, raster={
        "full_resolution": [16, 12], "origin": [9, 6],
    }, **_meta())
    assert unknown["raster"] is None
    assert MANIFEST.load_manifest(MANIFEST.sidecar_path(unknown["path"])) == unknown
