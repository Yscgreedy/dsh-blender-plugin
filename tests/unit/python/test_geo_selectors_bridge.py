# -*- coding: utf-8 -*-
"""selectors.py ⇄ geo_impl/topo.py 的桥接，与 sandbox.commit_bmesh_in_place 的原地保护（issue #61 PR1）。

三层各测各的：
  * selectors.py 的旧字典桥接（{by: ...}）+ dot_min + edge sharp 语义：纯记录，不需要 Blender；
  * topo.py 的委托层：按真实加载路径拿 _topo() 命名空间（bpy/bmesh 用 stub），bmesh 元素用 duck-typed 假体；
  * sandbox.commit_bmesh_in_place：bpy_mod 直接传假体（sandbox.py 在 import 期不碰 bpy）。

真几何（bmesh.ops 真的动面/边）仍属 Blender E2E，不在这里冒充。
"""

from __future__ import annotations

import importlib.util
import math
import pathlib
import sys
import types

import pytest

from bmesh_stub import install as install_bmesh_stub
from bmesh_stub import uninstall as uninstall_bmesh_stub
from bpy_stub import install as install_bpy_stub

from runtime.py.geometry import sandbox, selectors

ROOT = pathlib.Path(__file__).resolve().parents[3]
PY = ROOT / "runtime" / "py"
GEO = PY / "geometry" / "geo.py"
KIT = PY / "core" / "kit.py"


# ───────────────────────── duck-typed bmesh 元素（不装 bmesh） ─────────────────────────


class _Seq(list):
    """bmesh 元素序列的替身：记录 ensure_lookup_table / index_update 有没有被调用过。"""

    def __init__(self, items=(), layers=None):
        super().__init__(items)
        self.layers = layers
        self.lookup_calls = 0
        self.index_calls = 0

    def ensure_lookup_table(self):
        self.lookup_calls += 1

    def index_update(self):
        self.index_calls += 1


class _Face:
    def __init__(self, index, normal, center=(0.0, 0.0, 0.0), area=1.0, selected=False):
        self.index = index
        self.normal = normal
        self._center = center
        self._area = area
        self.select = selected

    def calc_center_median(self):
        return self._center

    def calc_area(self):
        return self._area


class _Edge:
    def __init__(self, index, v0, v1, faces=(), smooth=True, dihedral=0.0, selected=False):
        self.index = index
        self.verts = [types.SimpleNamespace(co=v0), types.SimpleNamespace(co=v1)]
        self._faces = tuple(faces)
        self.smooth = smooth
        self._dihedral = dihedral
        self.select = selected

    @property
    def link_faces(self):
        return [types.SimpleNamespace(index=i) for i in self._faces]

    def calc_face_angle(self):
        if len(self._faces) != 2:
            raise ValueError("face angle needs exactly two linked faces")
        return math.radians(self._dihedral)

    @property
    def is_boundary(self):
        return len(self._faces) == 1


class _BM:
    """假 bmesh：只提供 snapshot_bmesh 会摸的那几个属性。"""

    def __init__(self, faces=(), edges=()):
        layers = types.SimpleNamespace(string=types.SimpleNamespace(get=lambda name: None))
        self.faces = _Seq(faces, layers=layers)
        self.edges = _Seq(edges, layers=layers)


def _rim(angle_deg, z):
    rad = math.radians(angle_deg)
    return (math.cos(rad), math.sin(rad), z)


def _poked_cylinder() -> _BM:
    """圆柱顶盖 poke 之后：8 条端面辐条 dihedral=0，但 edge.smooth 仍是 True。

    面：0-7 顶盖扇形三角（法线 +Z）、8-15 底盖扇形三角（-Z）、16-23 侧壁（法线水平）；
    边：0-7 辐条（相邻两片同面三角 → 二面角 0）、8-15 顶/底环边、16-23 侧壁竖边。
    """
    faces = [_Face(i, (0.0, 0.0, 1.0), (0.0, 0.0, 0.5)) for i in range(8)]
    faces += [_Face(8 + i, (0.0, 0.0, -1.0), (0.0, 0.0, -0.5)) for i in range(8)]
    for i in range(8):
        mid = _rim(45.0 * i + 22.5, 0.0)
        faces.append(_Face(16 + i, (mid[0], mid[1], 0.0), (mid[0] * 0.5, mid[1] * 0.5, 0.0)))

    edges = []
    for i in range(8):
        edges.append(
            _Edge(i, (0.0, 0.0, 0.5), _rim(45.0 * i, 0.5), faces=(i, (i + 1) % 8), dihedral=0.0)
        )
    for i in range(8):
        edges.append(
            _Edge(
                8 + i,
                _rim(45.0 * i, 0.5),
                _rim(45.0 * (i + 1), 0.5),
                faces=(i, 16 + i),
                dihedral=90.0,
            )
        )
    for i in range(8):
        edges.append(
            _Edge(
                16 + i,
                _rim(45.0 * i, -0.5),
                _rim(45.0 * i, 0.5),
                faces=(16 + i, 16 + (i + 1) % 8),
                dihedral=90.0,
            )
        )
    return _BM(faces, edges)


# ───────────────────────── selectors.py：旧字典桥接 ─────────────────────────


def _tilted_faces() -> list[selectors.FaceRecord]:
    """0=+Z、1=-Z、2=与 +Z 成 30°（dot=cos30≈0.866）。"""
    return [
        selectors.FaceRecord(0, (0.0, 0.0, 1.0), (0.0, 0.0, 1.0)),
        selectors.FaceRecord(1, (0.0, 0.0, -1.0), (0.0, 0.0, -1.0)),
        selectors.FaceRecord(
            2,
            (0.0, math.sin(math.radians(30.0)), math.cos(math.radians(30.0))),
            (0.0, 1.0, 1.0),
        ),
    ]


def _edge_records() -> list[selectors.EdgeRecord]:
    return [
        # 边 0：标记成锐边（smooth=False），竖直
        selectors.EdgeRecord(0, (-0.5, -0.5, -0.5), (-0.5, -0.5, 0.5), (2, 4), dihedral_deg=90.0, smooth=False),
        # 边 1：竖直但 smooth 仍为 True（二面角 90 也不该被旧 sharp 选中）
        selectors.EdgeRecord(1, (0.5, -0.5, -0.5), (0.5, -0.5, 0.5), (2, 5), dihedral_deg=90.0),
        # 边 2：poke 端面辐条同款 —— 二面角 0、smooth=True
        selectors.EdgeRecord(2, (-0.5, -0.5, 0.5), (0.5, -0.5, 0.5), (0, 2), dihedral_deg=0.0),
        # 边 3：边界边
        selectors.EdgeRecord(3, (-0.5, 0.5, 0.5), (0.5, 0.5, 0.5), (0,), dihedral_deg=None, is_boundary=True),
    ]


class TestFaceNormalDotMin:
    def test_dot_min_wins_and_default_threshold_is_not_used(self) -> None:
        faces = _tilted_faces()
        assert selectors.select_faces(faces, {"by": "normal", "axis": (0.0, 0.0, 1.0), "dot_min": 0.8}).indices == (0, 2)
        assert selectors.select_faces(faces, {"by": "normal", "axis": (0.0, 0.0, 1.0), "dot_min": 0.95}).indices == (0,)

    def test_dot_min_beats_angle_deg_when_both_are_given(self) -> None:
        faces = _tilted_faces()
        loose_dot_tight_angle = {"by": "normal", "axis": (0.0, 0.0, 1.0), "dot_min": 0.8, "angle_deg": 5.0}
        assert selectors.select_faces(faces, loose_dot_tight_angle).indices == (0, 2)
        tight_dot_loose_angle = {"by": "normal", "axis": (0.0, 0.0, 1.0), "dot_min": 0.95, "angle_deg": 80.0}
        assert selectors.select_faces(faces, tight_dot_loose_angle).indices == (0,)

    def test_angle_deg_still_works_when_dot_min_is_absent(self) -> None:
        faces = _tilted_faces()
        assert selectors.select_faces(faces, {"by": "normal", "axis": (0.0, 0.0, 1.0), "angle_deg": 40.0}).indices == (0, 2)
        assert selectors.select_faces(faces, {"by": "normal", "axis": (0.0, 0.0, 1.0), "angle_deg": 20.0}).indices == (0,)


class TestEdgeLegacyDict:
    def test_all_index_boundary_and_abs_axis(self) -> None:
        edges = _edge_records()
        assert selectors.select_edges(edges, [], {"by": "all"}).indices == (0, 1, 2, 3)
        assert selectors.select_edges(edges, [], {"by": "index", "index": [0, 2]}).indices == (0, 2)
        assert selectors.select_edges(edges, [], {"by": "boundary"}).indices == (3,)
        assert selectors.select_edges(edges, [], {"by": "axis", "axis": (0.0, 0.0, 1.0), "dot_min": 0.9}).indices == (0, 1)

    def test_sharp_keeps_the_smooth_flag_not_the_dihedral(self) -> None:
        edges = _edge_records()
        assert selectors.select_edges(edges, [], {"by": "sharp"}).indices == (0,)
        # 二面角判据会把 dihedral=0 的端面辐条一起吞掉 —— 这正是不能混用的理由
        assert 2 in selectors.select_edges(edges, [], "sharp:0").indices
        assert 2 not in selectors.select_edges(edges, [], {"by": "sharp"}).indices

    def test_ring_is_not_this_module_s_job_and_unknown_by_fails_loudly(self) -> None:
        edges = _edge_records()
        with pytest.raises(ValueError) as ring:
            selectors.select_edges(edges, [], {"by": "ring", "from": 0})
        assert "ring" in str(ring.value)
        with pytest.raises(ValueError) as unknown:
            selectors.select_edges(edges, [], {"by": "magic"})
        assert "unknown_edge_dict_selector" in str(unknown.value)

    def test_dict_branch_dispatches_by_like_the_other_combinators(self) -> None:
        edges = _edge_records()
        both = {"and": [{"by": "index", "index": [0, 1, 2]}, {"by": "sharp"}]}
        assert selectors.select_edges(edges, [], both).indices == (0,)


class TestPokeCylinderSpokes:
    def test_poked_cap_spokes_are_coplanar_but_not_sharp(self) -> None:
        bm = _poked_cylinder()
        face_records, edge_records = selectors.snapshot_bmesh(bm)
        spokes = set(range(8))
        assert all(edge_records[i].dihedral_deg == 0.0 for i in spokes)
        # 旧 topo.py 的 sharp = edge.smooth is False：辐条 smooth=True ⇒ 一条都不选
        assert spokes.isdisjoint(selectors.select_edges(edge_records, face_records, {"by": "sharp"}).indices)
        # 换成二面角判据（"sharp:0"）就会把辐条全吞掉 —— 回归证据，不是可选项
        assert spokes <= set(selectors.select_edges(edge_records, face_records, "sharp:0").indices)

    def test_poked_spokes_survive_the_live_bmesh_path(self) -> None:
        bm = _poked_cylinder()
        picked, res = selectors.select_bmesh_edges(bm, {"by": "sharp"})
        assert picked == [] and res.empty is True
        bm.edges[5].smooth = False
        picked, res = selectors.select_bmesh_edges(bm, {"by": "sharp"})
        assert [edge.index for edge in picked] == [5] and res.empty is False

    def test_axis_uses_abs_direction_dot(self) -> None:
        bm = _poked_cylinder()
        picked, _res = selectors.select_bmesh_edges(bm, {"by": "axis", "axis": (0.0, 0.0, 1.0), "dot_min": 0.9})
        assert [edge.index for edge in picked] == list(range(16, 24))

    def test_bmesh_selection_refreshes_stale_lookup_tables(self) -> None:
        bm = _poked_cylinder()
        selectors.select_bmesh_faces(bm, {"by": "all"})
        selectors.select_bmesh_edges(bm, {"by": "all"})
        assert bm.faces.lookup_calls >= 1 and bm.edges.lookup_calls >= 1
        assert bm.faces.index_calls >= 1 and bm.edges.index_calls >= 1


# ───────────────────────── topo.py：委托层 ─────────────────────────


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, str(path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def topo_ns():
    install_bpy_stub()
    install_bmesh_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules["dsh_rt_kernel"] = kernel
    with open(KIT, encoding="utf-8") as fh:
        exec(compile(fh.read(), str(KIT), "exec"), {})
    module = _load(GEO, "dsh_geo_bridge_under_test")
    try:
        yield module._topo()
    finally:
        uninstall_bmesh_stub()
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved


class TestTopoDelegation:
    def test_pick_spec_accepts_strings_and_combinators(self, topo_ns) -> None:
        pick_spec = topo_ns["pick_spec"]
        assert pick_spec("top_rim", "edges") == "top_rim"
        assert pick_spec({"and": ["top_rim", {"by": "sharp"}]}, "edges") == {"and": ["top_rim", {"by": "sharp"}]}
        assert pick_spec({"or": [{"by": "boundary"}, "sharp:45"]}, "edges") == {
            "or": [{"by": "boundary"}, "sharp:45"]
        }
        assert pick_spec({"not": "boundary"}, "edges") == {"not": "boundary"}

    def test_combinator_items_still_get_the_legacy_defaults(self, topo_ns) -> None:
        pick_spec = topo_ns["pick_spec"]
        assert pick_spec({"and": [{"by": "normal", "axis": "Z"}]}, "faces") == {
            "and": [{"by": "normal", "axis": [0.0, 0.0, 1.0], "dot_min": 0.9}]
        }

    def test_pick_spec_keeps_legacy_dict_and_index_list(self, topo_ns) -> None:
        pick_spec = topo_ns["pick_spec"]
        assert pick_spec(None, "faces") == {"by": "all"}
        assert pick_spec(3, "faces") == {"by": "index", "index": [3]}
        assert pick_spec([0, 2], "edges") == {"by": "index", "index": [0, 2]}
        spec = pick_spec({"by": "normal", "axis": "Z"}, "faces")
        assert spec["axis"] == [0.0, 0.0, 1.0] and spec["dot_min"] == 0.9
        with pytest.raises(ValueError) as bad:
            pick_spec({"by": "magic"}, "faces")
        assert "normal" in str(bad.value)
        with pytest.raises(ValueError) as boolean:
            pick_spec(True, "faces")
        assert "faces" in str(boolean.value)

    def test_pick_faces_delegates_to_selectors_with_dot_min(self, topo_ns) -> None:
        bm = _poked_cylinder()
        spec = topo_ns["pick_spec"]({"by": "normal", "axis": "Z", "dot_min": 0.95}, "faces")
        assert [face.index for face in topo_ns["_pick_faces"](bm, spec)] == list(range(8))
        loose = topo_ns["pick_spec"]({"by": "normal", "axis": "Z", "dot_min": -0.5}, "faces")
        picked = {face.index for face in topo_ns["_pick_faces"](bm, loose)}
        assert set(range(8)) <= picked and set(range(16, 24)) <= picked
        assert set(range(8, 16)).isdisjoint(picked)

    def test_pick_edges_delegates_and_keeps_sharp_semantics(self, topo_ns) -> None:
        bm = _poked_cylinder()
        assert topo_ns["_pick_edges"](bm, {"by": "sharp"}) == []
        bm.edges[3].smooth = False
        assert [edge.index for edge in topo_ns["_pick_edges"](bm, {"by": "sharp"})] == [3]
        axis_spec = topo_ns["pick_spec"]({"by": "axis", "axis": "Z"}, "edges")
        assert [edge.index for edge in topo_ns["_pick_edges"](bm, axis_spec)] == list(range(16, 24))
        assert topo_ns["_pick_edges"](bm, {"by": "boundary"}) == []

    def test_selectors_loads_without_a_dunder_file(self, monkeypatch) -> None:
        """内联 exec（没有 __file__）时 selectors.py 也要靠 K.kernel_boot_path 找到 —— 否则真机 op 全挂。"""
        install_bpy_stub()
        install_bmesh_stub()
        saved = sys.modules.get("dsh_rt_kernel")
        saved_selectors = sys.modules.pop("dsh_geometry_selectors", None)
        kernel = types.ModuleType("dsh_rt_kernel")
        sys.modules["dsh_rt_kernel"] = kernel
        try:
            with open(KIT, encoding="utf-8") as fh:
                exec(compile(fh.read(), str(KIT), "exec"), {})
            kernel.kernel_boot_path = str(PY / "core" / "kernel_boot.py")
            kit = sys.modules["dsh_rt_kernel"].dsh_kit
            monkeypatch.setattr(kit, "find_runtime_file", lambda name: None)
            ns = {"__name__": "dsh_geo_inline_selectors_under_test", "K": kernel}
            exec(compile(GEO.read_text(encoding="utf-8"), "<inline geo.py>", "exec"), ns)
            topo = ns["_topo"]()
            bm = _poked_cylinder()
            spec = topo["pick_spec"]({"by": "normal", "axis": "Z", "dot_min": 0.95}, "faces")
            assert [face.index for face in topo["_pick_faces"](bm, spec)] == list(range(8))
            assert topo["_selectors"]().__name__ == "dsh_geometry_selectors"
        finally:
            uninstall_bmesh_stub()
            sys.modules.pop("dsh_geometry_selectors", None)
            if saved_selectors is not None:
                sys.modules["dsh_geometry_selectors"] = saved_selectors
            if saved is None:
                sys.modules.pop("dsh_rt_kernel", None)
            else:
                sys.modules["dsh_rt_kernel"] = saved

    def test_pick_faces_index_overflow_keeps_the_existing_wording(self, topo_ns) -> None:
        bm = _poked_cylinder()
        with pytest.raises(ValueError) as out_of_range:
            topo_ns["_pick_faces"](bm, {"by": "index", "index": [99]})
        assert "faces.index=99 越界" in str(out_of_range.value)
        with pytest.raises(ValueError) as ring:
            topo_ns["_pick_edges"](bm, {"by": "ring", "from": 0})
        assert "ring" in str(ring.value)


# ───────────────────────── sandbox.commit_bmesh_in_place ─────────────────────────


class _Slots(list):
    def append(self, material):
        super().append(material)


class _Mesh:
    def __init__(self, name, users=0, registry=None):
        self._name = name
        self._registry = registry
        self.materials = _Slots()
        self.props = {}
        self.users = users
        self.shape_keys = None
        self.updated = 0

    @property
    def name(self):
        return self._name

    @name.setter
    def name(self, value):
        candidate = str(value)
        registry = getattr(self, "_registry", None)
        if registry is not None:
            candidate = registry._unique_name(candidate, exclude=self)
        self._name = candidate

    def update(self):
        self.updated += 1

    def keys(self):
        return list(self.props)

    def __getitem__(self, key):
        return self.props[key]

    def __setitem__(self, key, value):
        self.props[key] = value


class _Meshes:
    def __init__(self):
        self.created = []
        self.removed = []
        self.live = []

    def _unique_name(self, name, exclude=None):
        """复刻 Blender 的 id 名冲突后缀：同名已存在就自动变 .001/.002。"""
        base = str(name)
        candidate = base
        suffix = 1
        while any(m is not exclude and m.name == candidate for m in self.live):
            candidate = "%s.%03d" % (base, suffix)
            suffix += 1
        return candidate

    def new(self, name):
        mesh = _Mesh(self._unique_name(name), registry=self)
        self.created.append(mesh)
        self.live.append(mesh)
        return mesh

    def remove(self, mesh):
        self.removed.append(mesh)
        if mesh in self.live:
            self.live.remove(mesh)


class _Objects:
    def __init__(self):
        self.created = []

    def new(self, name, mesh):
        obj = types.SimpleNamespace(name=name, data=mesh, type="MESH")
        self.created.append(obj)
        return obj


class _FakeBpy:
    """commit_bmesh_in_place 只用到 data.meshes / data.objects / app.background / ops.ed。"""

    def __init__(self):
        self.data = types.SimpleNamespace(meshes=_Meshes(), objects=_Objects())
        self.app = types.SimpleNamespace(background=True)
        self.ops = types.SimpleNamespace(ed=types.SimpleNamespace(undo_push=lambda *args, **kwargs: None))


class _MeshBuilder:
    def __init__(self):
        self.targets = []

    def to_mesh(self, mesh):
        self.targets.append(mesh)


def _commit(existing_obj):
    bpy_mod = _FakeBpy()
    receipt: dict = {}
    collection = types.SimpleNamespace(objects=types.SimpleNamespace(link=lambda obj: None))
    out = sandbox.commit_bmesh_in_place(
        bpy_mod,
        _MeshBuilder(),
        "Chassis",
        collection,
        existing_obj=existing_obj,
        push_undo=False,
        receipt=receipt,
    )
    return bpy_mod, receipt, out


def _existing(mesh, modifiers=()):
    return types.SimpleNamespace(name="Chassis", data=mesh, modifiers=list(modifiers))


class TestCommitBmeshInPlace:
    def test_replacement_reclaims_before_rename_so_mesh_name_has_no_dot_suffix(self) -> None:
        """真机 Blender 里 old_mesh 还占着名字时先改名会给新网格挂 .001（重命名顺序回归）。"""
        bpy_mod = _FakeBpy()
        collection = types.SimpleNamespace(objects=types.SimpleNamespace(link=lambda obj: None))
        old_mesh = bpy_mod.data.meshes.new("Chassis")
        existing = types.SimpleNamespace(name="Chassis", data=old_mesh, modifiers=[])
        for round_no in range(3):
            receipt: dict = {}
            out = sandbox.commit_bmesh_in_place(
                bpy_mod,
                _MeshBuilder(),
                "Chassis",
                collection,
                existing_obj=existing,
                push_undo=False,
                receipt=receipt,
            )
            assert out is existing
            assert out.data.name == "Chassis", (round_no, out.data.name, receipt)
            assert [mesh.name for mesh in bpy_mod.data.meshes.live] == ["Chassis"]
            assert "_dsh_tmp" not in out.data.name

    def test_keeps_material_slots_and_custom_properties(self) -> None:
        old_mesh = _Mesh("Chassis", users=0)
        steel = types.SimpleNamespace(name="Steel")
        paint = types.SimpleNamespace(name="Paint")
        old_mesh.materials.extend([steel, paint])
        old_mesh["dsh_tag"] = "chassis"
        old_mesh["_RNA_UI"] = {"dsh_tag": {"min": 0}}
        bpy_mod, receipt, out = _commit(_existing(old_mesh))

        new_mesh = bpy_mod.data.meshes.created[0]
        assert out is not None and out.data is new_mesh and new_mesh.name == "Chassis"
        assert list(new_mesh.materials) == [steel, paint]
        assert new_mesh["dsh_tag"] == "chassis"
        assert "_RNA_UI" not in new_mesh.props
        assert receipt["verdict"] == "pass" and receipt["ok"] is True
        assert receipt["preserved"]["material_slots"] == 2
        assert receipt["preserved"]["custom_properties"] == ["dsh_tag"]
        assert receipt["preserved"]["skipped_keys"] == ["_RNA_UI"]
        assert bpy_mod.data.meshes.removed == [old_mesh]

    def test_shape_keys_and_unapplied_modifiers_are_structured_warnings(self) -> None:
        old_mesh = _Mesh("Chassis", users=0)
        old_mesh.shape_keys = types.SimpleNamespace(key_blocks=[])
        modifiers = [types.SimpleNamespace(name="Bevel"), types.SimpleNamespace(name="Subsurf")]
        _, receipt, _out = _commit(_existing(old_mesh, modifiers=modifiers))

        codes = [warning["code"] for warning in receipt["warnings"]]
        assert "shape_keys_not_carried" in codes
        assert "unapplied_modifiers" in codes
        modifier_warning = next(w for w in receipt["warnings"] if w["code"] == "unapplied_modifiers")
        assert modifier_warning["modifiers"] == ["Bevel", "Subsurf"]
        assert modifier_warning["fix"]
        assert receipt["guards"]["shape_keys"] is True
        assert receipt["guards"]["unapplied_modifiers"] == ["Bevel", "Subsurf"]
        assert receipt["verdict"] == "degraded"

    def test_only_the_replaced_mesh_is_reclaimed(self) -> None:
        old_mesh = _Mesh("Chassis", users=0)
        bpy_mod, receipt, _out = _commit(_existing(old_mesh))
        assert bpy_mod.data.meshes.removed == [old_mesh]
        assert len(bpy_mod.data.meshes.created) == 1
        assert receipt["reclaimed"] == ["Chassis"]

    def test_mesh_still_used_elsewhere_is_not_reclaimed(self) -> None:
        old_mesh = _Mesh("Chassis", users=2)
        bpy_mod, receipt, _out = _commit(_existing(old_mesh))
        assert bpy_mod.data.meshes.removed == []
        assert receipt["reclaimed"] == []

    def test_creation_path_is_unchanged(self) -> None:
        bpy_mod = _FakeBpy()
        collection = types.SimpleNamespace(objects=types.SimpleNamespace(link=lambda obj: None))
        obj = sandbox.commit_bmesh_in_place(
            bpy_mod, _MeshBuilder(), "Bumper", collection, push_undo=False
        )
        assert obj.name == "Bumper" and obj.data.name == "Bumper"
        assert bpy_mod.data.meshes.removed == []
