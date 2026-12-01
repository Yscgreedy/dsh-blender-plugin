"""Minimal bmesh stub for contract-level tests (no Blender).

The ops added for issue #23 (edit-mode topology + quad cleanup) can only be
*executed* inside Blender: bmesh does the actual surgery. What can be pinned
without Blender is the contract layer: argument validation, unit conversion,
dispatch wiring and the receipt shape. Those paths must never touch bmesh, so
this stub makes "import bmesh" succeed and turns every real geometry call into
a loud RuntimeError instead of a plausible-looking result.

Used by tests/unit/python/test_geo_topo_ops.py and test_mesh_fix_quads.py.
"""

from __future__ import annotations

import sys
import types

_OPS = (
    "bevel",
    "bisect_plane",
    "bridge_loops",
    "contextual_create",
    "delete",
    "dissolve_degenerate",
    "dissolve_limit",
    "edgeloop_fill",
    "edgenet_fill",
    "extrude_edge_only",
    "extrude_face_region",
    "extrude_vert_edges",
    "holes_fill",
    "inset_individual",
    "inset_region",
    "join_triangles",
    "recalc_face_normals",
    "remove_doubles",
    "scale",
    "subdivide_edges",
    "translate",
)


def _unavailable(name):
    def call(*args, **kwargs):
        raise RuntimeError(
            "bmesh.ops.%s 在 stub 里不可执行：这些用例只覆盖契约层（校验/单位/回执装配），"
            "真正的拓扑操作要在 Blender 里跑" % name
        )

    call.__name__ = str(name)
    return call


def install():
    """Install a fake bmesh module and return it (idempotent)."""
    existing = sys.modules.get("bmesh")
    if existing is not None and getattr(existing, "_dsh_stub", False):
        return existing

    bmesh = types.ModuleType("bmesh")
    bmesh._dsh_stub = True
    bmesh.__path__ = []

    ops = types.ModuleType("bmesh.ops")
    for name in _OPS:
        setattr(ops, name, _unavailable(name))
    ops.__getattr__ = lambda name: _unavailable(name)
    bmesh.ops = ops

    bmesh_types = types.ModuleType("bmesh.types")
    for name in ("BMVert", "BMEdge", "BMFace", "BMesh", "BMLoop"):
        setattr(bmesh_types, name, type(name, (), {}))
    bmesh.types = bmesh_types

    def new_mesh():
        raise RuntimeError("bmesh.new() 在 stub 里不可用：几何体要在 Blender 里跑")

    bmesh.new = new_mesh

    sys.modules["bmesh"] = bmesh
    sys.modules["bmesh.ops"] = ops
    sys.modules["bmesh.types"] = bmesh_types
    return bmesh


def uninstall():
    for name in ("bmesh", "bmesh.ops", "bmesh.types"):
        sys.modules.pop(name, None)
