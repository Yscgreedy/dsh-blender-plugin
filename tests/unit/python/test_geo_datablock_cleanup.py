"""Orphan Mesh cleanup for the boolean cutter and the merge helper (issue #74).

`bpy.data.objects.remove()` unlinks the object but leaves its mesh datablock
orphaned (users == 0) in the file: a batch of cutters left one dead mesh each.
The fix removes only the mesh that belonged to the object we just deleted, and
only while nothing else uses it — never a global orphans_purge(), which would
also take the user's own orphans.

No Blender here: bpy/bmesh are stubs, and the parts of geo.boolean that need a
real depsgraph (bounding boxes, modifier apply, stamps) are replaced by doubles.
"""

from __future__ import annotations

import importlib.util
import pathlib
import sys
import types

import pytest

import bpy_stub
from bmesh_stub import install as install_bmesh_stub
from bmesh_stub import uninstall as uninstall_bmesh_stub

ROOT = pathlib.Path(__file__).resolve().parents[3]
PY = ROOT / "runtime" / "py"
GEO = PY / "geometry" / "geo.py"
KIT = PY / "core" / "kit.py"


class _Vec(list):
    """Just enough of a Vector for the boolean guard's span / containment math."""

    def __sub__(self, other):
        return _Vec([left - right for left, right in zip(self, other)])

    @property
    def length(self):
        return sum(value * value for value in self) ** 0.5


class _Mesh:
    def __init__(self, name, users):
        self.name = name
        self.users = users


class _Block(dict):
    """An id-block double: attribute access plus RNA custom-property assignment."""

    def __init__(self, name, data=None):
        super().__init__()
        self.name = name
        self.data = data
        self.type = "MESH"
        self.modifiers = types.SimpleNamespace(
            new=lambda *args, **kwargs: types.SimpleNamespace(), clear=lambda: None
        )


@pytest.fixture(scope="module")
def geo():
    bpy_stub.install()
    install_bmesh_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules["dsh_rt_kernel"] = kernel
    with open(KIT, encoding="utf-8") as fh:
        exec(compile(fh.read(), str(KIT), "exec"), {})
    spec = importlib.util.spec_from_file_location("dsh_geo_cleanup_under_test", str(GEO))
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    try:
        yield module
    finally:
        uninstall_bmesh_stub()
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved


@pytest.fixture
def bpy():
    return bpy_stub.install()


@pytest.fixture
def removed(geo, bpy, monkeypatch):
    """Record object/mesh removals instead of touching a real .blend file."""
    objects = []
    meshes = []
    monkeypatch.setattr(
        bpy.data,
        "objects",
        types.SimpleNamespace(remove=lambda obj, do_unlink=True: objects.append(obj)),
        raising=False,
    )
    monkeypatch.setattr(
        bpy.data,
        "meshes",
        types.SimpleNamespace(remove=lambda mesh: meshes.append(mesh)),
        raising=False,
    )
    # Everything below the datablock bookkeeping needs a live depsgraph.
    monkeypatch.setattr(geo, "_obb", lambda ob: [_Vec([0.0, 0.0, 0.0]), _Vec([1.0, 1.0, 1.0])])
    monkeypatch.setattr(
        geo, "mesh_stats", lambda ob: {"nonmanifold_edges": 0, "degenerate_faces": 0}
    )
    monkeypatch.setattr(geo, "apply_mods", lambda ob: ob)
    monkeypatch.setattr(geo, "_stamp", lambda *args, **kwargs: None)
    return objects, meshes


def _cutter(name, users):
    return _Block(name, data=_Mesh(name + "_mesh", users))


def test_boolean_removes_the_orphaned_cutter_mesh(geo, removed):
    objects, meshes = removed
    cutter = _cutter("__geocut", users=0)
    geo.boolean(_Block("target", data=_Mesh("target_mesh", 1)), cutter)
    assert [obj for obj in objects] == [cutter]
    assert meshes == [cutter.data]


def test_boolean_keeps_a_mesh_that_another_object_still_uses(geo, removed):
    objects, meshes = removed
    shared = _cutter("__geoshared", users=2)
    geo.boolean(_Block("target", data=_Mesh("target_mesh", 1)), shared)
    assert [obj for obj in objects] == [shared]
    assert meshes == []


def test_boolean_without_delete_cutter_touches_nothing(geo, removed):
    objects, meshes = removed
    cutter = _cutter("__geocut", users=0)
    geo.boolean(_Block("target", data=_Mesh("target_mesh", 1)), cutter, delete_cutter=False)
    assert objects == []
    assert meshes == []


def test_boolean_survives_a_failing_mesh_removal(geo, bpy, removed, monkeypatch):
    objects, _meshes = removed

    def boom(mesh):
        raise RuntimeError("mesh already gone")

    monkeypatch.setattr(bpy.data, "meshes", types.SimpleNamespace(remove=boom))
    cutter = _cutter("__geocut", users=0)
    geo.boolean(_Block("target", data=_Mesh("target_mesh", 1)), cutter)
    assert [obj for obj in objects] == [cutter]


def test_merge_removes_only_the_meshes_left_unused(geo, removed, monkeypatch):
    objects, meshes = removed
    monkeypatch.setattr(
        geo,
        "bmesh",
        types.SimpleNamespace(new=lambda: types.SimpleNamespace(from_mesh=lambda data: None)),
    )
    merged = _Block("GEO_merged")
    monkeypatch.setattr(geo, "solid", lambda *args, **kwargs: merged)

    shared = _Mesh("shared_mesh", users=2)
    orphan = _Mesh("orphan_mesh", users=0)
    first = _Block("cutter_a", data=shared)
    second = _Block("cutter_b", data=shared)
    third = _Block("cutter_c", data=orphan)

    out = geo._merge([first, second, third], "GEO_merged")

    assert objects == [first, second, third]
    # Two removals of a shared mesh never free it; the single-user one is freed.
    assert meshes == [orphan]
    assert out is merged
