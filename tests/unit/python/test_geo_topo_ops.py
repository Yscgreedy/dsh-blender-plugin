# -*- coding: utf-8 -*-
"""Contract tests for the edit-mode topology ops (issue #23, no Blender).

geo gains six contract ops that need a live mesh: extrude / inset /
bevel_edges / loopcut / knife_cut / bridge_loops. bmesh does the surgery, so
what this file pins is everything *before* bmesh: the op table, argument
validation (readable errors, allowed lists), object resolution and the mm ->
BU conversion of every length parameter. The geometry itself is real-Blender
E2E and is explicitly not covered here.
"""

from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import sys
import types

import pytest

from bmesh_stub import install as install_bmesh_stub
from bpy_stub import install as install_bpy_stub

ROOT = pathlib.Path(__file__).resolve().parents[3]
PY = ROOT / "runtime" / "py"
GEO = PY / "geometry" / "geo.py"
UNITS = PY / "geometry" / "geo_impl" / "units.py"
KIT = PY / "core" / "kit.py"

#: catalog ops this slice adds to the geo family (prefix stripped by the route).
TOPO_OPS = ("extrude", "inset", "bevel_edges", "loopcut", "knife_cut", "bridge_loops")


def _boot_kernel():
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules["dsh_rt_kernel"] = kernel
    with open(KIT, encoding="utf-8") as fh:
        exec(compile(fh.read(), str(KIT), "exec"), {})
    return kernel


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, str(path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def geo_api():
    install_bpy_stub()
    install_bmesh_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    kernel = _boot_kernel()
    module = _load(GEO, "dsh_geo_topo_under_test")
    try:
        yield module, kernel.dsh_geo_api
    finally:
        from bmesh_stub import uninstall as uninstall_bmesh_stub

        uninstall_bmesh_stub()
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved


@pytest.fixture(scope="module")
def units():
    install_bpy_stub()
    return _load(UNITS, "dsh_geo_units_under_test")


def call(api, op, payload):
    out = api["dispatch"](op, json.dumps(payload))
    return out if isinstance(out, dict) else json.loads(out)


def test_every_edit_mode_op_is_registered(geo_api):
    module, api = geo_api
    for op in TOPO_OPS:
        assert op in module.OPS, op
        assert op in api, op


def test_unknown_op_lists_the_table(geo_api):
    _, api = geo_api
    out = call(api, "extrude_faces", {"distance": 1})
    assert out["ok"] is False
    assert "unknown" in str(out["error"])
    assert set(TOPO_OPS) <= set(out["ops"])


def test_extrude_rejects_zero_distance(geo_api):
    _, api = geo_api
    out = call(api, "extrude", {"distance": 0})
    assert out["ok"] is False
    assert "distance" in str(out["error"])


def test_loopcut_rejects_non_positive_cuts(geo_api):
    _, api = geo_api
    out = call(api, "loopcut", {"cuts": 0})
    assert out["ok"] is False
    assert "cuts" in str(out["error"])


def test_bevel_edges_rejects_negative_offset(geo_api):
    _, api = geo_api
    out = call(api, "bevel_edges", {"offset": -1})
    assert out["ok"] is False
    assert "offset" in str(out["error"])


def test_inset_rejects_non_numeric_thickness(geo_api):
    _, api = geo_api
    out = call(api, "inset", {"thickness": "thick"})
    assert out["ok"] is False
    assert "thickness" in str(out["error"])


def test_knife_cut_requires_a_plane(geo_api):
    _, api = geo_api
    out = call(api, "knife_cut", {})
    assert out["ok"] is False
    assert "plane" in str(out["error"]) or "points" in str(out["error"])


def test_bridge_loops_rejects_out_of_range_segments(geo_api):
    _, api = geo_api
    out = call(api, "bridge_loops", {"edges_a": [0], "edges_b": [1], "segments": 99})
    assert out["ok"] is False
    assert "segments" in str(out["error"])


def test_face_selector_rejects_unknown_kind(geo_api):
    _, api = geo_api
    out = call(api, "extrude", {"distance": 1, "faces": {"by": "magic"}})
    assert out["ok"] is False
    assert "faces" in str(out["error"])
    assert "normal" in str(out["error"])


def test_missing_object_is_a_receipt_not_a_crash(geo_api):
    _, api = geo_api
    out = call(api, "extrude", {"objects": ["__no_such_object__"], "distance": 1})
    assert out["ok"] is False
    assert "对象不存在" in str(out["error"])


def test_mm_conversion_covers_every_new_length_param(units):
    kw, converted, feats = units._convert_op_args("extrude", {"distance": 10.0, "taper": 1.2}, 1000.0)
    assert kw["distance"] == pytest.approx(0.01)
    assert kw["taper"] == pytest.approx(1.2)
    assert converted == ["distance"]
    assert [name for name, _ in feats] == ["distance"]

    kw, converted, _ = units._convert_op_args("inset", {"thickness": 2.0, "depth": 1.0}, 1000.0)
    assert kw["thickness"] == pytest.approx(0.002)
    assert kw["depth"] == pytest.approx(0.001)
    assert converted == ["depth", "thickness"]

    kw, converted, _ = units._convert_op_args("bevel_edges", {"offset": 0.4}, 1000.0)
    assert kw["offset"] == pytest.approx(0.0004)
    assert converted == ["offset"]

    kw, converted, _ = units._convert_op_args(
        "knife_cut", {"plane": {"point": [10.0, 0.0, 0.0], "normal": [1.0, 0.0, 0.0]}}, 1000.0
    )
    assert kw["plane"]["point"] == [pytest.approx(0.01), 0.0, 0.0]
    assert kw["plane"]["normal"] == [1.0, 0.0, 0.0]
    assert converted == ["plane.point"]


def test_new_destructive_ops_ask_for_a_snapshot(units):
    for op in TOPO_OPS:
        assert op in units._DESTRUCTIVE_OPS, op

def test_bop_drops_only_unknown_keyword_errors(geo_api):
    module, _ = geo_api
    bop = module._topo()["_bop"]
    seen = {}

    def strict(**kw):
        if "affect" in kw:
            raise TypeError("bevel() got an unexpected keyword argument 'affect'")
        seen.update(kw)
        return {"ok": True}

    out, dropped = bop(strict, {"bm": object(), "offset": 1.0, "affect": "EDGES"}, ("affect",))
    assert out == {"ok": True}
    assert dropped == ["affect"]
    assert "affect" not in seen

    def bad_value(**kw):
        raise TypeError("offset must be a float, not a str")

    with pytest.raises(TypeError):
        bop(bad_value, {"bm": object(), "offset": "x"}, ("offset",))


def test_finish_surfaces_dropped_kwargs_and_partial_apply(geo_api):
    module, _ = geo_api
    finish = module._topo()["_finish"]
    rows = [
        {"name": "A", "ok": True, "applied": True, "before": {"verts": 8, "faces": 6},
         "after": {"verts": 8, "faces": 6}, "changed": False, "dropped_kwargs": ["clamp_overlap"]},
        {"name": "B", "ok": False, "applied": True, "error": "ValueError: ring",
         "before": {"verts": 4, "faces": 1}, "after": {"verts": 4, "faces": 1}},
        {"name": "C", "ok": False, "applied": False, "error": "ValueError: empty"},
    ]
    rec = finish(rows)
    assert rec["ok"] is False
    assert rec["verdict"] == "degraded"
    assert rec["dropped_kwargs"] == ["clamp_overlap"]
    assert "不等价" in rec["reason"]
    assert rec["applied_objects"] == ["A", "B"]
    assert rec["failed_objects"] == ["B", "C"]
    assert rec["partial"] is True
    assert rec["mesh_stats_before"] == {"verts": 12, "faces": 7}
    assert rec["mesh_stats"] == {"verts": 12, "faces": 7}


def test_every_geo_op_declares_its_unit_story(geo_api, units):
    module, _ = geo_api
    known = set(units._CONVERTERS) | set(units._NO_LENGTH_OPS)
    missing = sorted(set(module.OPS) - known)
    assert missing == [], missing


def test_unknown_op_fails_closed_in_mm_mode(units):
    with pytest.raises(ValueError) as excinfo:
        units._convert_op_args("__no_such_op__", {"distance": 10.0}, 1000.0)
    assert "unit 换算表里没有 op" in str(excinfo.value)


def test_topo_loads_from_disk_without_inline_source(tmp_path):
    """内联 bootstrap（__file__ 指向临时脚本）也能按 K.kernel_boot_path 找到包内 topo.py。"""
    install_bpy_stub()
    install_bmesh_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    kernel = _boot_kernel()
    kernel.kernel_boot_path = str(PY / "core" / "kernel_boot.py")
    job = tmp_path / "job_script.py"
    job.write_text("", encoding="utf-8")
    src = GEO.read_text(encoding="utf-8")
    ns = {"__name__": "dsh_geo_inline_under_test", "__file__": str(job)}
    try:
        exec(compile(src, "<inline geo.py>", "exec"), ns)
        topo = ns["_topo"]()
        assert callable(topo["extrude"])
        assert callable(topo["_bop"])
        assert "shared" in topo
    finally:
        from bmesh_stub import uninstall as uninstall_bmesh_stub

        uninstall_bmesh_stub()
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved

def _exec_geo_without_file(ns_extra, monkeypatch, kernel):
    """按 GUI /act 的形态加载 geo.py：ns 里没有 __file__，find_runtime_file 也拿不到答案，
    只剩调用方显式给的那条线索（kernel_boot_path 或 _dsh_win_path）。"""
    kit = sys.modules["dsh_rt_kernel"].dsh_kit
    monkeypatch.setattr(kit, "find_runtime_file", lambda name: None)
    src = GEO.read_text(encoding="utf-8")
    ns = {"__name__": "dsh_geo_inline_no_file_under_test", "K": kernel}
    ns.update(ns_extra)
    exec(compile(src, "<inline geo.py · no __file__>", "exec"), ns)
    return ns


def test_geo_impl_path_resolves_from_kernel_boot_path_without_dunder_file(monkeypatch):
    """内联 exec（无 __file__）时，K.kernel_boot_path 是唯一线索 —— topo 必须还能加载出来。"""
    install_bpy_stub()
    install_bmesh_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    kernel = _boot_kernel()
    kernel.kernel_boot_path = str(PY / "core" / "kernel_boot.py")
    try:
        ns = _exec_geo_without_file({"K": kernel}, monkeypatch, kernel)
        path = ns["_geo_impl_path"]("topo")
        assert os.path.isfile(path), path
        assert path.endswith(os.path.join("geo_impl", "topo.py")), path
        topo = ns["_topo"]()
        for name in TOPO_OPS:
            assert callable(topo[name]), name
        assert "shared" in topo
    finally:
        from bmesh_stub import uninstall as uninstall_bmesh_stub

        uninstall_bmesh_stub()
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved


def test_geo_impl_path_fails_closed_with_no_clue_at_all(monkeypatch):
    """三条线索全无（无 __file__ / 无 kernel_boot_path / find_runtime_file 给不出路径）⇒ 可执行建议的 RuntimeError。"""
    install_bpy_stub()
    install_bmesh_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    kernel = _boot_kernel()
    assert getattr(kernel, "kernel_boot_path", None) is None
    try:
        with pytest.raises(RuntimeError) as excinfo:
            _exec_geo_without_file({"K": kernel}, monkeypatch, kernel)
        text = str(excinfo.value)
        assert "加载不到 geo_impl/" in text, text
        assert "preload=\"geo\"" in text, text
    finally:
        from bmesh_stub import uninstall as uninstall_bmesh_stub

        uninstall_bmesh_stub()
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved


def test_geo_impl_path_uses_dsh_win_path_rewrite(monkeypatch):
    """WSL 宿主 + Windows 侧 Blender：/home/... 形态的 __file__ 经 _dsh_win_path 改写后仍可 isfile。"""
    install_bpy_stub()
    install_bmesh_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    kernel = _boot_kernel()
    real_dir = str(PY / "geometry")
    fake_dir = "/home/agent/plugin/runtime/py/geometry"
    # Windows 上 abspath("/home/...") 会带盘符，所以前缀也按 abspath 归一后再比。
    fake_root = os.path.dirname(os.path.abspath(fake_dir + "/geo.py"))
    calls = []

    def fake_win(path):
        calls.append(path)
        if path.startswith(fake_root):
            rest = path[len(fake_root):].lstrip("\\/")
            return os.path.join(real_dir, rest)
        return None

    try:
        ns = _exec_geo_without_file(
            {"K": kernel, "__file__": fake_dir + "/geo.py", "_dsh_win_path": fake_win},
            monkeypatch,
            kernel,
        )
        path = ns["_geo_impl_path"]("topo")
        assert os.path.isfile(path), path
        assert path.startswith(real_dir), path
        assert any(p.startswith(fake_root) for p in calls), calls
    finally:
        from bmesh_stub import uninstall as uninstall_bmesh_stub

        uninstall_bmesh_stub()
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved


def test_bop_passes_bm_positionally_for_real_bmesh_ops(geo_api):
    module, _ = geo_api
    bop = module._topo()["_bop"]
    seen = {}

    def real_style(bm, *, offset, affect="EDGES"):
        seen["bm"] = bm
        seen["offset"] = offset
        seen["affect"] = affect
        return {"faces": []}

    sentinel_bm = object()
    out, dropped = bop(real_style, {"bm": sentinel_bm, "offset": 0.2, "affect": "EDGES"}, ("affect",))
    assert out == {"faces": []}
    assert dropped == []
    assert seen["bm"] is sentinel_bm


def test_topo_objs_accepts_preresolved_object_references(geo_api):
    module, _ = geo_api
    topo = module._topo()
    ob = types.SimpleNamespace(name="TopoBox", type="MESH", data=types.SimpleNamespace(vertices=[1]))
    assert topo["_objs"]([ob]) == [ob]


def test_run_object_delegates_to_apply_without_recursing(geo_api, monkeypatch):
    module, _ = geo_api
    topo = module._topo()
    ob = types.SimpleNamespace(name="TopoBox", type="MESH", data=types.SimpleNamespace(vertices=[1]))
    rows = []
    monkeypatch.setitem(topo["extrude"].__globals__, "_apply", lambda target, build: {"name": target.name, "ok": True, "applied": True})
    assert topo["_run_object"](ob, lambda bm: {}, rows) is True
    assert rows == [{"name": "TopoBox", "ok": True, "applied": True}]
