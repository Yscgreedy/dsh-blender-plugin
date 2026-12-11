# -*- coding: utf-8 -*-
"""#89 回归：deliver_export 缺 glb / gate_spec 路径 · img_digest 默认目录污染 · asm_export(merge) 重复对象。

三条都是从 Case 06 / Case 07 现场抠出来的 ops 契约缺口，本文件用 bpy stub + 隔离包把
"看到的行为"钉死（真 Blender 行为仍由 tests/e2e/blender/native/* 覆盖）：

  A  deliver_export：fmt 白名单含 glb，GLB 写出来能被读回（三角面/节点/bbox/版本）并进 manifest 校验；
     gate_spec 接受 .json/.py 路径字符串（与 gate_run 的 spec_path 同口径），内联 dict 行为不变。
  B  img_digest：未显式给 out_dir 时产物落工作区（DSH_WORK_DIR / 内核 out_dir / 临时目录），
     绝不写进只读源图同级目录；显式 out_dir 仍然优先。
  C  asm_merge / asm_export(merge=true)：场景里已有同名部件时不再 append 一份副本（可显式 append），
     且 merge 路径只导出本次合并产物，不再把全场景 mesh 都算进去。
"""
from __future__ import annotations

import contextlib
import importlib
import json
import math
import sys
import tempfile
import types
from pathlib import Path

import pytest

from bpy_stub import install as install_bpy_stub

ROOT = Path(__file__).resolve().parents[3]
RUNTIME_PY = ROOT / "runtime" / "py"
KIT_FILE = RUNTIME_PY / "core" / "kit.py"


# ───────────────────────────────── 共享装填helper ─────────────────────────────────

def _boot_kernel():
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules["dsh_rt_kernel"] = kernel
    with open(KIT_FILE, encoding="utf-8") as fh:
        exec(compile(fh.read(), str(KIT_FILE), "exec"), {})
    return kernel


@contextlib.contextmanager
def _clean_modules(prefixes):
    saved = {}
    for name in list(sys.modules):
        if any(name == p or name.startswith(p + ".") for p in prefixes):
            saved[name] = sys.modules.pop(name)
    try:
        yield
    finally:
        for name in list(sys.modules):
            if any(name == p or name.startswith(p + ".") for p in prefixes):
                del sys.modules[name]
        sys.modules.update(saved)


# ───────────────────────────────── A. deliver_export ─────────────────────────────────

@contextlib.contextmanager
def _deliver_pkg():
    """独立 boot：真 bpy stub + 新 kernel + 隔离加载 export/deliver_impl 整个包。"""
    with _clean_modules(("bpy", "_dsh89_deliver", "dsh_rt_kernel", "dsh_kernel_boot")):
        install_bpy_stub()
        kernel = _boot_kernel()
        impl_dir = RUNTIME_PY / "export" / "deliver_impl"
        spec = importlib.util.spec_from_file_location(
            "_dsh89_deliver", str(impl_dir / "__init__.py"),
            submodule_search_locations=[str(impl_dir)])
        pkg = importlib.util.module_from_spec(spec)
        sys.modules["_dsh89_deliver"] = pkg
        spec.loader.exec_module(pkg)
        yield kernel, pkg


def _glb_parts():
    verts = [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    faces = [[0, 1, 2], [0, 1, 3]]
    normals = [[0.0, 0.0, 1.0], [0.0, -1.0, 0.0]]
    parts = [{"name": "BOX", "verts": verts, "faces": faces, "normals": normals,
              "triangles": 2, "degenerate": 0, "material": "m_box",
              "material_ref": "mat_BOX", "material_source": "principled_base_color",
              "kd": [0.5, 0.5, 0.5], "guessed": False}]
    mats = [{"ref": "mat_BOX", "src": "m_box", "kd": [0.5, 0.5, 0.5],
             "source": "principled_base_color", "rough": None, "metal": None,
             "objects": ["BOX"]}]
    return parts, mats


def _glb_norm():
    box = {"bbox_before_min": [0.0, 0.0, 0.0], "bbox_before_max": [1.0, 1.0, 1.0],
           "bbox_before_size": [1.0, 1.0, 1.0], "bbox_after_min": [0.0, 0.0, 0.0],
           "bbox_after_max": [1.0, 1.0, 1.0], "bbox_after_size": [1.0, 1.0, 1.0],
           "center": [0.5, 0.5, 0.5], "scale": 1.0}
    box.update({"applied": False, "target_half_extent": 1.0})
    return box


def _glb_units():
    return {"scale_length": 1.0, "meters_per_unit": 1.0, "millimeters_per_unit": 1000.0,
            "unit_system": "METRIC", "length_unit": "METERS",
            "note": "1 场景单位 = 1 m = 1000 mm"}


def test_deliver_fmt_whitelist_accepts_glb(tmp_path):
    with _deliver_pkg() as (_kernel, mod):
        assert "glb" in mod._DV_FORMATS
        pre, err = mod._dv_precheck(str(tmp_path), "glb", 1.0, "lamp")
        assert err is None, err
        assert pre["f"] == "glb"
        pre_bad, err_bad = mod._dv_precheck(str(tmp_path), "usdz", 1.0, "lamp")
        assert pre_bad is None
        assert err_bad["ok"] is False and "glb" in err_bad["allowed"]


def test_deliver_glb_writes_a_readable_container(tmp_path):
    with _deliver_pkg() as (_kernel, mod):
        parts, mats = _glb_parts()
        files, werr = mod._dv_write_files("glb", "lamp", str(tmp_path), True, parts, mats,
                                         ["# head"], [], 2)
        assert werr is None, werr
        rec = files["glb"]
        raw = (tmp_path / "lamp.glb").read_bytes()
        assert raw[:4] == b"glTF"
        assert rec["bytes"] == len(raw) and len(raw) % 4 == 0
        scan = mod._dv_scan_glb(rec["path"])
        assert "error" not in scan, scan
        assert scan["version"] == 2
        assert scan["triangles"] == 2
        assert scan["nodes"] == 1 and scan["meshes"] == 1
        assert scan["materials"] == 1
        assert scan["bbox_min"] == pytest.approx([0.0, 0.0, 0.0])
        assert scan["bbox_max"] == pytest.approx([1.0, 1.0, 1.0])


def test_deliver_glb_empty_scene_still_writes_a_valid_container(tmp_path):
    with _deliver_pkg() as (_kernel, mod):
        target = tmp_path / "empty.glb"
        mod._dv_write_glb(str(target), [], [], "empty")
        scan = mod._dv_scan_glb(str(target))
        assert "error" not in scan, scan
        assert scan["triangles"] == 0 and scan["nodes"] == 0


def test_deliver_glb_export_enters_manifest_and_verifies(tmp_path):
    with _deliver_pkg() as (_kernel, mod):
        parts, mats = _glb_parts()
        nm = "lamp"
        files, werr = mod._dv_write_files("glb", nm, str(tmp_path), True, parts, mats,
                                         ["# head"], [], 2)
        assert werr is None, werr
        counts = {"objects": 1, "triangles": 2, "vertices": 4, "materials": 1,
                  "groups": 1, "usemtl": 1, "usemtl_unique": 1}
        man, merr = mod._dv_write_manifest(nm, "glb", str(tmp_path), files,
                                           [{"name": "BOX", "triangles": 2, "vertices": 4}],
                                           counts, mats, _glb_units(), _glb_norm(), [], {}, 0, [])
        assert merr is None, merr
        assert man["path"].endswith("lamp_manifest.json")
        out = json.loads(mod.deliver_verify(str(tmp_path)))
        assert out["ok"] is True, out.get("failed_checks")
        assert "triangle_count_match:lamp.glb" not in out["failed_checks"]
        assert any(c["name"].startswith("triangle_count_match:lamp.glb") for c in out["checks"])
        # 文件被改一个字节 ⇒ md5 校验必须 FAIL（不是"存在就算过"）
        target = tmp_path / "lamp.glb"
        blob = bytearray(target.read_bytes())
        blob[-1] = (blob[-1] + 1) % 256
        target.write_bytes(bytes(blob))
        broken = json.loads(mod.deliver_verify(str(tmp_path)))
        assert broken["ok"] is False
        assert any(name.startswith("md5_match:lamp.glb") for name in broken["failed_checks"])


def test_deliver_gate_spec_accepts_a_json_path(tmp_path):
    spec_path = tmp_path / "gate_spec.json"
    spec_path.write_text(json.dumps({"name": "lamp", "gates": []}), encoding="utf-8")
    with _deliver_pkg() as (kernel, mod):
        seen = []
        kernel.dsh_kit.register_port(
            "gate_run", lambda payload: seen.append(payload) or {"ok": True, "verdict": "pass"}, 3)
        rec, err = mod._dv_export_gate(True, False, "", str(spec_path), None, None, [])
        assert err is None, err
        assert rec["verdict"] == "pass"
        assert seen[0]["spec"] is None
        assert seen[0]["spec_path"] == str(spec_path)


def test_deliver_gate_spec_inline_dict_is_unchanged(tmp_path):
    with _deliver_pkg() as (kernel, mod):
        seen = []
        kernel.dsh_kit.register_port(
            "gate_run", lambda payload: seen.append(payload) or {"ok": True, "verdict": "pass"}, 3)
        rec, err = mod._dv_export_gate(True, False, "", {"name": "lamp"}, "assembly", {"g": {}}, [])
        assert err is None, err
        assert seen == [{"spec": {"name": "lamp"}, "preset": "assembly", "overrides": {"g": {}}}]


# ───────────────────────────────── B. img_digest 默认目录 ─────────────────────────────────

@pytest.fixture(scope="module")
def img_lib():
    with _clean_modules(("bpy", "render", "dsh_rt_kernel", "dsh_kernel_boot")):
        install_bpy_stub()
        _boot_kernel()
        sys.path.insert(0, str(RUNTIME_PY))
        try:
            yield importlib.import_module("render.imgtools_impl")
        finally:
            sys.path.remove(str(RUNTIME_PY))


def _source_image(tmp_path):
    src = tmp_path / "fixtures"
    src.mkdir()
    img = src / "ref-table-lamp.png"
    img.write_bytes(b"not-a-real-png")
    return img, src


def test_digest_default_dir_goes_to_work_dir(img_lib, tmp_path, monkeypatch):
    img, src = _source_image(tmp_path)
    work = tmp_path / "work"
    monkeypatch.setenv("DSH_WORK_DIR", str(work))
    ddir, stem = img_lib._digest_dir(str(img), None)
    assert stem == "ref-table-lamp"
    assert Path(ddir) == work / "img_digest" / "ref-table-lamp_digest"
    assert not (src / "ref-table-lamp_digest").exists()


def test_digest_default_dir_falls_back_to_tempdir(img_lib, tmp_path, monkeypatch):
    img, src = _source_image(tmp_path)
    monkeypatch.delenv("DSH_WORK_DIR", raising=False)
    monkeypatch.delenv("DSH_OUTDIR", raising=False)
    ddir, _stem = img_lib._digest_dir(str(img), None)
    assert Path(ddir) == Path(tempfile.gettempdir()) / "img_digest" / "ref-table-lamp_digest"
    assert not (src / "ref-table-lamp_digest").exists()


def test_digest_explicit_out_dir_wins(img_lib, tmp_path, monkeypatch):
    img, _src = _source_image(tmp_path)
    monkeypatch.setenv("DSH_WORK_DIR", str(tmp_path / "work"))
    target = tmp_path / "explicit"
    ddir, _stem = img_lib._digest_dir(str(img), str(target))
    assert Path(ddir) == target


def test_digest_visual_records_its_output_dir(img_lib, tmp_path, monkeypatch):
    import numpy as np
    img, _src = _source_image(tmp_path)
    monkeypatch.setenv("DSH_WORK_DIR", str(tmp_path / "work"))
    visual = sys.modules["render.imgtools_impl.digest.visual"]
    monkeypatch.setattr(visual, "_save", lambda arr, path: str(path))
    ctx = {"p": str(img), "arr": np.zeros((8, 8, 4), dtype=np.float32), "bbox": None,
           "features": [], "lines": [], "scale": {}, "crop_max_px": 64}
    visual._digest_visual(ctx, [], None, True)
    assert Path(ctx["digest_dir"]) == tmp_path / "work" / "img_digest" / "ref-table-lamp_digest"


# ───────────────────────────────── C. asm_merge / asm_export(merge) ─────────────────────────────────

class _Matrix:
    """mathutils.Matrix 的最小实现：Identity/Translation/Diagonal + 4×4 乘法。"""

    def __init__(self, rows=None):
        self.rows = rows or [[1.0 if i == j else 0.0 for j in range(4)] for i in range(4)]

    @classmethod
    def Identity(cls, n=4):
        return cls()

    @classmethod
    def Translation(cls, vec):
        m = cls()
        for i, v in enumerate(list(vec)[:3]):
            m.rows[i][3] = float(v)
        return m

    @classmethod
    def Diagonal(cls, values):
        m = cls()
        for i, v in enumerate(list(values)[:4]):
            m.rows[i][i] = float(v)
        return m

    def __matmul__(self, other):
        if isinstance(other, _Matrix):
            rows = [[sum(self.rows[i][k] * other.rows[k][j] for k in range(4)) for j in range(4)]
                    for i in range(4)]
            return _Matrix(rows)
        return list(other)


class _Vector:
    def __init__(self, values=(0.0, 0.0, 0.0)):
        self.values = [float(v) for v in values]

    def __iter__(self):
        return iter(self.values)

    def __len__(self):
        return len(self.values)

    def __getitem__(self, index):
        return self.values[index]

    def __sub__(self, other):
        return _Vector([a - b for a, b in zip(self.values, other)])

    def normalized(self):
        norm = math.sqrt(sum(v * v for v in self.values)) or 1.0
        return _Vector([v / norm for v in self.values])

    @property
    def length(self):
        return math.sqrt(sum(v * v for v in self.values))


class _FakeObj:
    def __init__(self, name, kind="MESH"):
        self.name = name
        self.type = kind
        self.hide_render = False
        self.hide_viewport = False
        self.data = None
        self.matrix_world = _Matrix.Identity(4)
        self.props = {}

    def __setitem__(self, key, value):
        self.props[key] = value

    def __getitem__(self, key):
        return self.props[key]

    def select_set(self, value):
        pass


class _ObjStore(dict):
    def remove(self, ob, do_unlink=True):
        self.pop(str(ob.name), None)


class _LinkList:
    """collection.objects 的最小实现：可 len()/迭代/link()。"""

    def __init__(self):
        self._items = []

    def link(self, ob):
        self._items.append(ob)

    def __len__(self):
        return len(self._items)

    def __iter__(self):
        return iter(self._items)


class _FakeColl:
    def __init__(self, name):
        self.name = name
        self.objects = _LinkList()


class _CollStore(dict):
    def new(self, name):
        coll = _FakeColl(name)
        self[name] = coll
        return coll

    def remove(self, coll, do_unlink=True):
        self.pop(str(coll.name), None)


class _FakeLibraries:
    """记录 libraries.load 的调用与 append 请求（真 Blender 在 with 之后才落对象）。"""

    def __init__(self, contents, store):
        self.contents = contents
        self.store = store
        self.loads = []
        self.appended = []

    def load(self, path, link=False):
        lib = self

        @contextlib.contextmanager
        def _ctx():
            lib.loads.append(str(path))
            data_from = types.SimpleNamespace(objects=list(lib.contents.get(str(path), [])))
            data_to = types.SimpleNamespace(objects=[])
            yield data_from, data_to
            for name in list(getattr(data_to, "objects", []) or []):
                lib.store[str(name)] = _FakeObj(str(name))
            lib.appended.append(list(getattr(data_to, "objects", []) or []))

        return _ctx()


@pytest.fixture(scope="module")
def asm_lib():
    names = ("mathutils", "mathutils.bvhtree")
    saved_mu = {name: sys.modules.get(name) for name in names}
    for name in names:
        sys.modules.pop(name, None)
    mathutils = types.ModuleType("mathutils")
    mathutils.Vector = _Vector
    mathutils.Matrix = _Matrix
    mathutils.Euler = type("Euler", (), {"__init__": lambda self, *a, **k: None,
                                         "to_matrix": lambda self: types.SimpleNamespace(to_4x4=lambda: _Matrix())})
    bvhtree = types.ModuleType("mathutils.bvhtree")
    bvhtree.BVHTree = type("BVHTree", (), {"FromPolygons": staticmethod(lambda *a, **k: None)})
    mathutils.bvhtree = bvhtree
    sys.modules["mathutils"] = mathutils
    sys.modules["mathutils.bvhtree"] = bvhtree
    try:
        with _clean_modules(("bpy", "assembly", "dsh_rt_kernel", "dsh_kernel_boot")):
            install_bpy_stub()
            _boot_kernel()
            sys.path.insert(0, str(RUNTIME_PY))
            try:
                pkg = importlib.import_module("assembly.assembly_impl")
                yield types.SimpleNamespace(
                    bpy=sys.modules["bpy"], pkg=pkg, merge=sys.modules["assembly.assembly_impl.merge"],
                    targets=sys.modules["assembly.assembly_impl.export.targets"],
                    export=sys.modules["assembly.assembly_impl.export"])
            finally:
                sys.path.remove(str(RUNTIME_PY))
    finally:
        for name in names:
            sys.modules.pop(name, None)
        for name, module in saved_mu.items():
            if module is not None:
                sys.modules[name] = module


def _install_scene(asm, monkeypatch, scene_names, contents, coll_items=()):
    """假场景：objects 存储 + collections + libraries + view_layer + save_as_mainfile。"""
    store = _ObjStore({name: _FakeObj(name) for name in scene_names})
    colls = _CollStore()
    if coll_items:
        merged = colls.new("ASM_MERGED")
        for name in coll_items:
            merged.objects.link(store[name])
    lib = _FakeLibraries(contents, store)
    monkeypatch.setattr(asm.bpy.data, "objects", store)
    monkeypatch.setattr(asm.bpy.data, "collections", colls)
    monkeypatch.setattr(asm.bpy.data, "libraries", lib)
    scene = types.SimpleNamespace(
        objects=list(store.values()),
        collection=types.SimpleNamespace(children=types.SimpleNamespace(link=lambda c: None)))
    monkeypatch.setattr(asm.bpy.context, "scene", scene)
    monkeypatch.setattr(asm.bpy.context, "view_layer",
                        types.SimpleNamespace(objects=list(store.values()), active=None,
                                              update=lambda: None, objects_active=None))
    monkeypatch.setattr(asm.bpy.ops, "wm", types.SimpleNamespace(
        save_as_mainfile=lambda filepath, copy=True: Path(filepath).write_bytes(b"BLEND")))
    return store, colls, lib


def _manifest(tmp_path, parts):
    path = tmp_path / "assembly.json"
    path.write_text(json.dumps({
        "schema": "dsh-assembly-manifest/1", "units": "mm",
        "coord": {"up": "Z", "forward": "-Y"}, "assembly": "case07", "version": 1,
        "sealed": False, "sealed_md5": None, "parts": parts,
        "interfaces": [], "allow_pairs": []}), encoding="utf-8")
    return str(path)


def _part_file(tmp_path, name):
    p = tmp_path / name
    p.write_bytes(b"BLEND")
    return str(p)


def test_merge_plan_reuses_parts_that_already_exist_in_scene(asm_lib, tmp_path, monkeypatch):
    part_file = _part_file(tmp_path, "lamp_base.blend")
    man = _manifest(tmp_path, [{"id": "Lamp_Base", "file": part_file, "objects": ["Lamp_Base"]}])
    _store, _colls, _lib = _install_scene(
        asm_lib, monkeypatch, ["Lamp_Base"], {part_file: ["Lamp_Base"]})
    out = json.loads(asm_lib.pkg.asm_merge(manifest=man, dry_run=True))
    assert out["ok"] is True, out.get("error")
    assert out["scene_policy"] == "reuse"
    assert out["scene_reuse"] == [{"part": "Lamp_Base", "objects": ["Lamp_Base"]}]
    entry = out["parts"][0]
    assert entry["reuse_from_scene"] == ["Lamp_Base"]
    assert entry["target_names"] == {"Lamp_Base": "Lamp_Base"}
    assert out["objects_total"] == 1


def test_merge_append_policy_keeps_the_old_prefixed_copy(asm_lib, tmp_path, monkeypatch):
    part_file = _part_file(tmp_path, "lamp_base.blend")
    man = _manifest(tmp_path, [{"id": "Lamp_Base", "file": part_file, "objects": ["Lamp_Base"]}])
    _install_scene(asm_lib, monkeypatch, ["Lamp_Base"], {part_file: ["Lamp_Base"]})
    out = json.loads(asm_lib.pkg.asm_merge(manifest=man, dry_run=True, scene_policy="append"))
    assert out["ok"] is True, out.get("error")
    assert out["scene_reuse"] == []
    assert out["parts"][0]["target_names"] == {"Lamp_Base": "Lamp_Base__Lamp_Base"}
    bad = json.loads(asm_lib.pkg.asm_merge(manifest=man, dry_run=True, scene_policy="clobber"))
    assert bad["ok"] is False and "scene_policy" in bad["error"]


def test_merge_does_not_append_a_second_copy_of_a_scene_part(asm_lib, tmp_path, monkeypatch):
    part_file = _part_file(tmp_path, "lamp_base.blend")
    man = _manifest(tmp_path, [{"id": "Lamp_Base", "file": part_file, "objects": ["Lamp_Base"]}])
    store, _colls, lib = _install_scene(
        asm_lib, monkeypatch, ["Lamp_Base"], {part_file: ["Lamp_Base"]})
    out = json.loads(asm_lib.pkg.asm_merge(manifest=man, out_blend=str(tmp_path / "out" / "m.blend"),
                                          dry_run=False, gate=False, snapshot=False,
                                          recalc_normals=False))
    assert out["ok"] is True, out.get("error")
    assert out["objects_total"] == 1
    assert out["merged"][0]["reused_from_scene"] is True
    assert out["merged"][0]["object"] == "Lamp_Base"
    assert "Lamp_Base__Lamp_Base" not in store
    assert lib.appended == [[]] or lib.appended == []


def test_merge_export_targets_only_the_merge_result(asm_lib, monkeypatch):
    scene = ["Lamp_Base", "Lamp_Stem", "Lamp_Base__Lamp_Base"]
    _install_scene(asm_lib, monkeypatch, scene, {})
    for name in scene:
        asm_lib.bpy.data.objects[name].type = "MESH"
    ctx = {"flags": {"merge": True, "dry_run": False},
           "merge_rec": {"merged": [{"object": "Lamp_Base__Lamp_Base"}]},
           "scope": None, "objects": None, "m": None}
    monkeypatch.setattr(asm_lib.targets, "asm_gate",
                        lambda **kwargs: json.dumps({"ok": True, "verdict": "pass"}))
    err, out = asm_lib.targets._asm_resolve_targets(ctx)
    assert err is None, err
    assert out["names"] == ["Lamp_Base__Lamp_Base"]


def test_merge_export_scene_cleanup_removes_only_appended_copies(asm_lib, monkeypatch):
    scene = ["Lamp_Base", "Lamp_Base__Lamp_Base"]
    store, _colls, _lib = _install_scene(asm_lib, monkeypatch, scene, {}, coll_items=scene)
    ctx = {"flags": {"merge": True, "dry_run": False}, "cleanup_scene": True,
           "merge_rec": {"merged": [
               {"object": "Lamp_Base__Lamp_Base"},
               {"object": "Lamp_Base", "reused_from_scene": True}]}}
    out = asm_lib.targets._asm_restore_scene(ctx)
    assert out["scene_cleanup"]["removed"] == ["Lamp_Base__Lamp_Base"]
    assert "Lamp_Base" in store and "Lamp_Base__Lamp_Base" not in store
