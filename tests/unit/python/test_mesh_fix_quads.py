# -*- coding: utf-8 -*-
"""Contract tests for the post-boolean quad cleanup ops (issue #23, no Blender).

mesh_fix gains two ops: fix_quads (limited dissolve -> tris_to_quads, the
post-boolean cleanup chain) and fix_tris_to_quads (one step). The bmesh work
needs Blender; this file pins the dispatch table, argument validation, the
polygon accounting used in the receipts and the fail-closed object lookup.
"""

from __future__ import annotations

import json
import pathlib
import sys
import types

import pytest

from bmesh_stub import install as install_bmesh_stub
from bpy_stub import install as install_bpy_stub

ROOT = pathlib.Path(__file__).resolve().parents[3]
PY = ROOT / "runtime" / "py"
MESH_FIX = PY / "geometry" / "mesh_fix.py"
KIT = PY / "core" / "kit.py"


class _Mesh:
    """最薄的 mesh 替身：只带 _poly_counts 需要的那一个字段。"""

    def __init__(self, sizes):
        self.polygons = [types.SimpleNamespace(vertices=list(range(n))) for n in sizes]


def _boot():
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules["dsh_rt_kernel"] = kernel
    with open(KIT, encoding="utf-8") as fh:
        exec(compile(fh.read(), str(KIT), "exec"), {})
    return kernel


@pytest.fixture(scope="module")
def fix():
    install_bpy_stub()
    install_bmesh_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    kernel = _boot()
    import importlib.util

    spec = importlib.util.spec_from_file_location("dsh_mesh_fix_under_test", str(MESH_FIX))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    try:
        yield module, kernel.dsh_fix_api
    finally:
        from bmesh_stub import uninstall as uninstall_bmesh_stub

        uninstall_bmesh_stub()
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved


def call(api, op, payload):
    out = api["dispatch"](op, json.dumps(payload))
    return out if isinstance(out, dict) else json.loads(out)


def test_the_quad_ops_are_exposed_as_functions_and_in_the_table(fix):
    module, api = fix
    assert callable(module.fix_quads)
    assert callable(module.fix_tris_to_quads)
    for op in ("quads", "tris_to_quads"):
        assert op in api, op
        assert op in module.fix_help(), op


def test_unknown_op_lists_the_quad_ops(fix):
    _, api = fix
    out = call(api, "quadify", {"objects": ["x"]})
    assert out["ok"] is False
    assert "unknown" in str(out["error"])
    assert {"quads", "tris_to_quads"} <= set(out["ops"])


def test_quads_rejects_out_of_range_angle(fix):
    _, api = fix
    out = call(api, "quads", {"angle_limit_deg": 500})
    assert out["ok"] is False
    assert "angle_limit_deg" in str(out["error"])


def test_quads_rejects_unknown_arguments(fix):
    _, api = fix
    out = call(api, "quads", {"bogus": 1})
    assert out["ok"] is False
    assert "不认识的参数" in str(out["error"])
    assert "angle_limit_deg" in str(out.get("allowed"))


def test_tris_to_quads_rejects_non_bool_flag(fix):
    _, api = fix
    out = call(api, "tris_to_quads", {"cmp_uvs": "yes"})
    assert out["ok"] is False
    assert "cmp_uvs" in str(out["error"])


def test_poly_counts_splits_tris_quads_and_ngons(fix):
    module, _ = fix
    sizes = [len(p.vertices) for p in _Mesh([3, 4, 4, 5, 3]).polygons]
    counts = module._poly_counts(sizes)
    assert counts == {"faces": 5, "tris": 2, "quads": 2, "ngons": 1, "tris_total": 9}


def test_missing_object_is_a_receipt_not_a_crash(fix):
    _, api = fix
    out = call(api, "quads", {"objects": ["__no_such_object__"]})
    assert out["ok"] is False
    assert "对象不存在" in str(out["error"])

def test_clean_verdict_is_audit_compatible(fix):
    module, _ = fix
    open_shell = {"boundary_edges": 4, "nonmanifold_edges": 4, "degenerate_faces": 0,
                  "loose_verts": 0, "loose_edges": 0}
    strict = module._clean_verdict(open_shell)
    assert strict["clean"] is False
    assert strict["bad_fields"] == ["nonmanifold_edges"]
    assert strict["real_nonmanifold"] == 4

    relaxed = module._clean_verdict(open_shell, allow_open_shell=True)
    assert relaxed["clean"] is True
    assert relaxed["real_nonmanifold"] == 0
    assert relaxed["open_shell_opt_out"] is True

    dirty = module._clean_verdict({"boundary_edges": 0, "nonmanifold_edges": 2,
                                   "degenerate_faces": 1, "loose_verts": 0, "loose_edges": 0},
                                  allow_open_shell=True)
    assert dirty["clean"] is False
    assert dirty["bad_fields"] == ["nonmanifold_edges", "degenerate_faces"]


def test_audit_receipt_is_fail_closed_without_the_port(fix):
    module, _ = fix
    rec = module._audit_receipt([])
    assert rec["state"] == "unavailable"
    rec2 = module._audit_receipt([type("O", (), {"name": "P01"})()])
    assert rec2["state"] in ("unavailable", "error")
    assert rec2["source"] == "port:audit_mesh"
    assert "error" in rec2 or "reason" in rec2


def test_quads_accepts_audit_flags_and_rejects_non_bools(fix):
    _, api = fix
    for name in ("audit", "audit_self_intersect", "allow_open_shell"):
        out = call(api, "quads", {name: "yes"})
        assert out["ok"] is False, name
        assert name in str(out["error"]), out
    out = call(api, "tris_to_quads", {"audit": 1})
    assert out["ok"] is False
    assert "audit" in str(out["error"])

def test_audit_receipt_reads_the_kernel_port(fix):
    module, _ = fix
    payloads = []

    def fake_audit(payload):
        payloads.append(dict(payload))
        return {"ok": True, "state": "pass", "clean": True, "reason": "",
                "totals": {"degenerate_faces": 0, "boundary_edges": 0, "nonmanifold_edges": 0}}

    module._KIT.register_port("audit_mesh", fake_audit, 1)
    rec = module._audit_receipt([type("O", (), {"name": "P01"})()], self_intersect=True)
    assert rec["state"] == "pass"
    assert rec["source"] == "port:audit_mesh"
    assert rec["totals"] == {"degenerate_faces": 0, "boundary_edges": 0, "nonmanifold_edges": 0}
    assert payloads and payloads[0]["objects"] == ["P01"]
    assert payloads[0]["summary_only"] is True and payloads[0]["self_intersect"] is True
