# -*- coding: utf-8 -*-
"""Native E2E: mesh sandbox commit/scratch/guards + selectors/topo bridge (#61).

Runs inside a real Blender 4.2 / 5.x process through native_runner.py.  The
assertions are behavioural (datablock names/counts, preserved RNA state, real
bmesh topology) instead of duck-typed doubles, so version differences show up.
"""

from __future__ import annotations

import importlib.util
import json
import math
import re
import sys

import bmesh
import bpy

SCRATCH_FOREIGN = "_dsh_eval_scratch_foreign"

_MODULES = {}


def _load(ctx, name):
    if name in _MODULES:
        return _MODULES[name]
    path = ctx.repo_root / "runtime" / "py" / "geometry" / (name + ".py")
    if not path.is_file():
        raise AssertionError("runtime module missing: %s" % path)
    spec = importlib.util.spec_from_file_location("dsh_native_" + name, str(path))
    module = importlib.util.module_from_spec(spec)
    # dataclasses resolve annotations via sys.modules[cls.__module__].
    sys.modules["dsh_native_" + name] = module
    try:
        spec.loader.exec_module(module)
    except BaseException:
        sys.modules.pop("dsh_native_" + name, None)
        raise
    _MODULES[name] = module
    return module


def _sandbox(ctx):
    return _load(ctx, "sandbox")


def _selectors(ctx):
    return _load(ctx, "selectors")


_BOX_VERTS = (
    (-0.5, -0.5, -0.5), (0.5, -0.5, -0.5), (0.5, 0.5, -0.5), (-0.5, 0.5, -0.5),
    (-0.5, -0.5, 0.5), (0.5, -0.5, 0.5), (0.5, 0.5, 0.5), (-0.5, 0.5, 0.5),
)
_BOX_FACES = ((0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4), (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7))


def _box_bmesh(sx=1.0, sy=1.0, sz=1.0):
    bm = bmesh.new()
    verts = [bm.verts.new((x * sx, y * sy, z * sz)) for x, y, z in _BOX_VERTS]
    for indices in _BOX_FACES:
        bm.faces.new([verts[i] for i in indices])
    bm.normal_update()
    return bm


def _commit_bm(sb, bm, name, coll, existing=None, receipt=None):
    try:
        return sb.commit_bmesh_in_place(
            bpy, bm, name, coll, existing_obj=existing, push_undo=False, receipt=receipt
        )
    finally:
        bm.free()


def _mesh_names():
    return sorted(m.name for m in bpy.data.meshes)


def _object_names():
    return sorted(o.name for o in bpy.data.objects)


def _suffixed(names):
    return [n for n in names if re.search(r"\.\d{3,}$", n)]


def _call(api, op, **kw):
    raw = api["dispatch"](op, json.dumps(kw))
    return json.loads(raw) if isinstance(raw, str) else raw


def _metrics_from_bmesh(sb, bm):
    verts = [(float(v.co[0]), float(v.co[1]), float(v.co[2])) for v in bm.verts]
    has_nan = sb.vertices_have_nan_or_inf(verts)
    boundary = 0
    nonmanifold = 0
    for edge in bm.edges:
        linked = len(edge.link_faces)
        if linked == 1:
            boundary += 1
        if linked != 2:
            nonmanifold += 1
    degenerate = 0
    for face in bm.faces:
        try:
            if float(face.calc_area()) <= 1e-9:
                degenerate += 1
        except Exception:
            pass
    volume = None
    try:
        bm.normal_update()
        volume = abs(float(bm.calc_volume(signed=True)))
    except Exception:
        volume = None
    bbox = None
    if verts and not has_nan:
        xs = [v[0] for v in verts]
        ys = [v[1] for v in verts]
        zs = [v[2] for v in verts]
        bbox = ((min(xs), min(ys), min(zs)), (max(xs), max(ys), max(zs)))
    return sb.MeshMetrics(
        verts=len(verts),
        faces=len(bm.faces),
        watertight=boundary == 0 and nonmanifold == 0,
        nonmanifold_edges=nonmanifold,
        boundary_edges=boundary,
        degenerate_faces=degenerate,
        volume=volume,
        bbox=bbox,
        has_nan_or_inf=has_nan,
    )


def _make_poked_cylinder(name, segments=8):
    """Cylinder with n-gon caps; caller pokes the top cap later."""
    bm = bmesh.new()
    bottom = []
    top = []
    for i in range(segments):
        angle = 2.0 * math.pi * i / segments
        x, y = math.cos(angle), math.sin(angle)
        bottom.append(bm.verts.new((x, y, -1.0)))
        top.append(bm.verts.new((x, y, 1.0)))
    for i in range(segments):
        j = (i + 1) % segments
        bm.faces.new((bottom[i], bottom[j], top[j], top[i]))
    bm.faces.new(top)
    bm.faces.new(list(reversed(bottom)))
    bm.normal_update()
    mesh = bpy.data.meshes.new(name + "_mesh")
    bm.to_mesh(mesh)
    bm.free()
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    bpy.context.view_layer.update()
    return obj


# ───────────────────────── sandbox: commit bookkeeping ─────────────────────────


def test_repeated_commit_and_batch_export_have_zero_suffix_or_mesh_leak(ctx):
    sb = _sandbox(ctx)
    coll = bpy.data.collections.new("COL_Batch")
    bpy.context.scene.collection.children.link(coll)
    target = coll.name
    orphan = bpy.data.meshes.new("UserOwnedOrphan")
    ctx.require("unrelated orphan mesh created with users==0", orphan.users == 0, orphan.users)

    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "Chassis", coll, receipt=receipt)
    ctx.require("initial create ok", receipt.get("ok") is True and receipt.get("action") == "create", receipt)
    ctx.check("create names exact", obj.name == "Chassis" and obj.data.name == "Chassis" and receipt.get("mesh") == "Chassis", receipt)
    for round_no in range(4):
        receipt = {}
        obj = _commit_bm(sb, _box_bmesh(sz=1.0 + 0.1 * round_no), "Chassis", coll, existing=obj, receipt=receipt)
        ctx.check(
            "replace round %d: in-place pass" % round_no,
            receipt.get("ok") is True and receipt.get("verdict") == "pass" and receipt.get("action") == "replace_in_place",
            receipt,
        )
        ctx.check(
            "replace round %d: mesh name stays Chassis" % round_no,
            obj.data.name == "Chassis" and receipt.get("mesh") == "Chassis",
            (obj.data.name, receipt.get("mesh")),
        )
        ctx.check(
            "replace round %d: own old mesh reclaimed" % round_no,
            receipt.get("reclaimed") == ["Chassis"],
            receipt.get("reclaimed"),
        )
    ctx.check("no .001/.002 after repeated commits", not _suffixed(_mesh_names()) and not _suffixed(_object_names()), _mesh_names())

    names = sb.deterministic_batch_names("Wheel", 3)
    existing = {o.name: coll.name for o in coll.objects}
    plan = sb.plan_commit_targets(names, existing, target_collection=target)
    ctx.check("batch plan creates three wheels", [i.action for i in plan.items] == ["create"] * 3 and plan.stale_to_remove == (), plan)
    for item in plan.items:
        _commit_bm(sb, _box_bmesh(), item.name, coll, receipt={})

    existing = {o.name: coll.name for o in coll.objects}
    plan_same = sb.plan_commit_targets(names, existing, target_collection=target)
    ctx.check("regenerating same batch replaces in place", [i.action for i in plan_same.items] == ["replace_in_place"] * 3 and plan_same.stale_to_remove == (), plan_same)
    for item in plan_same.items:
        obj = bpy.data.objects[item.name]
        receipt = {}
        obj = _commit_bm(sb, _box_bmesh(sz=1.25), item.name, coll, existing=obj, receipt=receipt)
        ctx.check("batch replace %s clean" % item.name, receipt.get("reclaimed") == [item.name] and obj.data.name == item.name, (receipt.get("reclaimed"), obj.data.name))

    existing = {o.name: coll.name for o in coll.objects}
    names2 = sb.deterministic_batch_names("Wheel", 2)
    plan_shrink = sb.plan_commit_targets(
        names2, existing, target_collection=target, batch_prefixes={"Wheel": 2}
    )
    ctx.check("shrinking batch marks Wheel_2 stale", plan_shrink.stale_to_remove == ("Wheel_2",), plan_shrink)
    for item in plan_shrink.items:
        obj = bpy.data.objects[item.name]
        _commit_bm(sb, _box_bmesh(sz=1.25), item.name, coll, existing=obj, receipt={})
    for stale_name in plan_shrink.stale_to_remove:
        stale = bpy.data.objects.get(stale_name)
        if stale is not None:
            stale_mesh = stale.data
            bpy.data.objects.remove(stale, do_unlink=True)
            if stale_mesh.users == 0:
                bpy.data.meshes.remove(stale_mesh)

    ctx.check("batch object set exact", sorted(o.name for o in coll.objects) == ["Chassis", "Wheel_0", "Wheel_1"], sorted(o.name for o in coll.objects))
    ctx.check("mesh datablocks exact (only user orphan kept)", _mesh_names() == ["Chassis", "UserOwnedOrphan", "Wheel_0", "Wheel_1"], _mesh_names())
    ctx.check("no .001/.002 and no _dsh_tmp leftovers", not _suffixed(_mesh_names()) and not [n for n in _mesh_names() if "_dsh_tmp" in n], _mesh_names())
    kept = bpy.data.meshes.get("UserOwnedOrphan")
    ctx.check("unrelated user orphan was never purged", kept is not None and kept.users == 0, _mesh_names())


def test_commit_in_place_preserves_material_slots_and_custom_properties(ctx):
    sb = _sandbox(ctx)
    coll = bpy.context.scene.collection
    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "PreserveMe", coll, receipt=receipt)
    steel = bpy.data.materials.new("E2E_Steel")
    paint = bpy.data.materials.new("E2E_Paint")
    obj.data.materials.append(steel)
    obj.data.materials.append(paint)
    obj.data["dsh_tag"] = "chassis"
    obj.data["dsh_rev"] = 7
    obj.data["dsh_weight"] = 2.5
    obj.data["dsh_flags"] = True
    obj.data["dsh_sizes"] = [1, 2, 3]
    obj.data["_RNA_UI"] = {"dsh_tag": {"min": 0}}
    old_mesh = obj.data
    old_ptr = old_mesh.as_pointer()
    old_name = old_mesh.name
    ctx.require("setup: keys include _RNA_UI", "_RNA_UI" in old_mesh.keys() and "dsh_tag" in old_mesh.keys(), list(old_mesh.keys()))

    for round_no in range(2):
        receipt = {}
        obj = _commit_bm(sb, _box_bmesh(sz=1.2 + round_no), "PreserveMe", coll, existing=obj, receipt=receipt)
        new_mesh = obj.data
        expected_skipped = ["_RNA_UI"] if round_no == 0 else []
        ctx.check("round %d: data replaced by a new mesh" % round_no, new_mesh.as_pointer() != old_ptr, (new_mesh.name, old_name))
        ctx.check("round %d: material slots preserved in order" % round_no, [m.name for m in new_mesh.materials] == ["E2E_Steel", "E2E_Paint"], [m.name if m else None for m in new_mesh.materials])
        ctx.check("round %d: material slot objects are the same IDs" % round_no, new_mesh.materials[0].as_pointer() == steel.as_pointer() and new_mesh.materials[1].as_pointer() == paint.as_pointer(), [m.name for m in new_mesh.materials])
        ctx.check("round %d: string/int/float/bool/array custom props preserved" % round_no, new_mesh.get("dsh_tag") == "chassis" and new_mesh.get("dsh_rev") == 7 and abs(float(new_mesh.get("dsh_weight")) - 2.5) < 1e-6 and new_mesh.get("dsh_flags") is True and list(new_mesh.get("dsh_sizes")) == [1, 2, 3], {k: new_mesh.get(k) for k in new_mesh.keys()})
        ctx.check("round %d: internal _RNA_UI not carried" % round_no, "_RNA_UI" not in new_mesh.keys(), list(new_mesh.keys()))
        preserved = receipt.get("preserved") or {}
        ctx.check("round %d: receipt reports preserved state" % round_no, receipt.get("verdict") == "pass" and receipt.get("ok") is True and preserved.get("material_slots") == 2 and set(preserved.get("custom_properties") or []) == {"dsh_tag", "dsh_rev", "dsh_weight", "dsh_flags", "dsh_sizes"} and preserved.get("skipped_keys") == expected_skipped and receipt.get("warnings") == [], receipt)
        ctx.check("round %d: mesh name clean" % round_no, new_mesh.name == "PreserveMe" and receipt.get("mesh") == "PreserveMe" and not _suffixed(_mesh_names()), _mesh_names())
        old_mesh = new_mesh
        old_ptr = new_mesh.as_pointer()
        old_name = new_mesh.name


def test_commit_guards_shape_keys_and_unapplied_modifiers(ctx):
    sb = _sandbox(ctx)
    coll = bpy.context.scene.collection
    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "GuardMe", coll, receipt=receipt)
    obj.shape_key_add(name="Basis", from_mix=False)
    obj.shape_key_add(name="Smile", from_mix=False)
    ctx.require("setup: shape keys present", obj.data.shape_keys is not None and len(obj.data.shape_keys.key_blocks) >= 2, obj.data.shape_keys)
    obj.modifiers.new(name="Bevel", type="BEVEL")
    obj.modifiers.new(name="Subsurf", type="SUBSURF")
    ctx.require("setup: modifiers present", [m.name for m in obj.modifiers] == ["Bevel", "Subsurf"], [m.name for m in obj.modifiers])
    old_mesh = obj.data
    old_ptr = old_mesh.as_pointer()

    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "GuardMe", coll, existing=obj, receipt=receipt)
    new_mesh = obj.data
    warnings = receipt.get("warnings") or []
    codes = [w.get("code") for w in warnings]
    ctx.check("guarded commit is explicit degraded, not silent pass", receipt.get("ok") is True and receipt.get("verdict") == "degraded" and receipt.get("degraded") is True, {k: receipt.get(k) for k in ("ok", "verdict", "degraded")})
    ctx.check("shape key guard warning emitted", "shape_keys_not_carried" in codes, codes)
    ctx.check("unapplied modifier guard warning emitted", "unapplied_modifiers" in codes, codes)
    mod_warning = next((w for w in warnings if w.get("code") == "unapplied_modifiers"), {})
    ctx.check("modifier warning names both modifiers", mod_warning.get("modifiers") == ["Bevel", "Subsurf"], mod_warning)
    ctx.check("all guard warnings carry fix instructions", all(w.get("fix") for w in warnings), warnings)
    guards = receipt.get("guards") or {}
    ctx.check("receipt guard flags match", guards.get("shape_keys") is True and guards.get("unapplied_modifiers") == ["Bevel", "Subsurf"], guards)
    ctx.check("old shape keys are not falsely claimed carried", new_mesh.as_pointer() != old_ptr and new_mesh.shape_keys is None, new_mesh.shape_keys)
    ctx.check("object-level modifier stack stays intact", [m.name for m in obj.modifiers] == ["Bevel", "Subsurf"], [m.name for m in obj.modifiers])
    ctx.check("old mesh reclaimed and new mesh has no suffix", receipt.get("reclaimed") == ["GuardMe"] and new_mesh.name == "GuardMe" and not _suffixed(_mesh_names()), (receipt.get("reclaimed"), new_mesh.name, _mesh_names()))


def test_commit_reclaims_only_owned_mesh_and_keeps_foreign_orphans(ctx):
    sb = _sandbox(ctx)
    coll = bpy.context.scene.collection
    orphan = bpy.data.meshes.new("UserOrphanKeep")
    ctx.require("unrelated orphan created", orphan.users == 0, orphan.users)
    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "Owned", coll, receipt=receipt)
    old_mesh = obj.data
    old_name = old_mesh.name
    old_ptr = old_mesh.as_pointer()
    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "Owned", coll, existing=obj, receipt=receipt)
    live_ptrs = [m.as_pointer() for m in bpy.data.meshes]
    ctx.check("own old mesh reclaimed", receipt.get("reclaimed") == ["Owned"] and old_ptr not in live_ptrs and _mesh_names().count(old_name) == 1, (receipt.get("reclaimed"), _mesh_names()))
    ctx.check("foreign orphan untouched by commit", bpy.data.meshes.get("UserOrphanKeep") is not None and bpy.data.meshes["UserOrphanKeep"].users == 0, _mesh_names())
    ctx.check("no .001 residue after exclusive replace", not _suffixed(_mesh_names()), _mesh_names())

    other = bpy.data.objects.new("SharedUser", obj.data)
    coll.objects.link(other)
    shared_old = obj.data
    ctx.require("shared mesh has two users", shared_old.users == 2, shared_old.users)
    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "Owned", coll, existing=obj, receipt=receipt)
    ctx.check("shared old mesh is not reclaimed", receipt.get("reclaimed") == [] and bpy.data.meshes.get(shared_old.name) is not None, receipt.get("reclaimed"))
    ctx.check("other object still owns the old mesh", other.data.as_pointer() == shared_old.as_pointer() and shared_old.users == 1, (other.data.name, shared_old.users))
    ctx.check("target got a distinct new mesh", obj.data.as_pointer() != shared_old.as_pointer(), (obj.data.name, shared_old.name))
    ctx.check("foreign orphan still exists", bpy.data.meshes.get("UserOrphanKeep") is not None, _mesh_names())


def test_eval_modifier_in_scratch_cleanup_on_success_and_exception(ctx):
    sb = _sandbox(ctx)
    coll = bpy.context.scene.collection
    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "ScratchSource", coll, receipt=receipt)
    src = obj.data
    foreign = bpy.data.meshes.new(SCRATCH_FOREIGN)
    before_meshes = _mesh_names()
    before_objects = _object_names()
    ctx.require("foreign scratch-like orphan created", foreign.users == 0, foreign.users)

    def configure(scratch):
        mod = scratch.modifiers.new("Bevel", "BEVEL")
        mod.width = 0.05
        mod.segments = 2

    result = sb.eval_modifier_in_scratch(bpy, src, configure)
    ctx.check("scratch eval returns a new caller-owned mesh", result is not None and result.as_pointer() != src.as_pointer() and result.users == 0, (result.name, result.users))
    ctx.check("modifier was evaluated in scratch (verts grew)", len(result.vertices) > len(src.vertices), (len(result.vertices), len(src.vertices)))
    ctx.check("no scratch objects remain after success", [o.name for o in bpy.data.objects if o.name.startswith(sb.SCRATCH_OBJECT_PREFIX)] == [], _object_names())
    ctx.check("only foreign scratch-ish orphan remains after success", [m.name for m in bpy.data.meshes if m.name.startswith(sb.SCRATCH_OBJECT_PREFIX)] == [SCRATCH_FOREIGN], _mesh_names())
    ctx.check("source object/mesh intact after success", obj.data.as_pointer() == src.as_pointer() and src.name == "ScratchSource", (obj.data.name, src.name))
    bpy.data.meshes.remove(result)
    ctx.check("caller drops result -> meshes back to before", _mesh_names() == before_meshes, _mesh_names())

    def boom(scratch):
        scratch.modifiers.new("Bevel", "BEVEL")
        raise RuntimeError("boom from configure_fn")

    caught = None
    try:
        sb.eval_modifier_in_scratch(bpy, src, boom)
    except RuntimeError as exc:
        caught = str(exc)
    ctx.check("configure_fn exception propagates", caught == "boom from configure_fn", caught)
    ctx.check("no scratch objects remain after exception", [o.name for o in bpy.data.objects if o.name.startswith(sb.SCRATCH_OBJECT_PREFIX)] == [], _object_names())
    ctx.check("only foreign scratch-ish orphan remains after exception", [m.name for m in bpy.data.meshes if m.name.startswith(sb.SCRATCH_OBJECT_PREFIX)] == [SCRATCH_FOREIGN], _mesh_names())
    ctx.check("foreign orphan preserved after exception", bpy.data.meshes.get(SCRATCH_FOREIGN) is not None, _mesh_names())
    ctx.check("scene datablocks unchanged after exception", _mesh_names() == before_meshes and _object_names() == before_objects, (_mesh_names(), _object_names()))


# ───────────────────────── validation / guards / compact diff ─────────────────────────


def test_mesh_validation_hard_rollback_and_compact_diff(ctx):
    sb = _sandbox(ctx)
    coll = bpy.context.scene.collection
    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "RollbackTarget", coll, receipt=receipt)
    mat = bpy.data.materials.new("KeepMat")
    obj.data.materials.append(mat)
    obj.data["keep_me"] = "yes"
    target_ptr = obj.data.as_pointer()
    target_name = obj.data.name

    good_bm = _box_bmesh()
    good = _metrics_from_bmesh(sb, good_bm)
    good_bm.free()
    pass_out = sb.validate_mesh_metrics(good)
    ctx.check("valid cube passes", pass_out.ok is True and pass_out.verdict == "pass" and pass_out.rolled_back is False, pass_out)

    nan_bm = _box_bmesh()
    nan_bm.verts.ensure_lookup_table()
    nan_bm.verts[0].co.x = float("nan")
    nan_metrics = _metrics_from_bmesh(sb, nan_bm)
    nan_bm.free()
    nan_out = sb.validate_mesh_metrics(nan_metrics)
    ctx.check("NaN mesh hard-fails with rolled_back", nan_out.ok is False and nan_out.verdict == "fail" and nan_out.rolled_back is True and nan_out.error_code == "nan_or_inf_vertex", nan_out)
    nan_diff = sb.format_compact_diff("RollbackTarget", nan_metrics, good)
    ctx.check("NaN compact diff keeps fail + rolled_back", nan_diff.get("ok") is False and nan_diff.get("verdict") == "fail" and nan_diff.get("rolled_back") is True and nan_diff.get("error_code") == "nan_or_inf_vertex", nan_diff)

    empty_bm = bmesh.new()
    empty_metrics = _metrics_from_bmesh(sb, empty_bm)
    empty_bm.free()
    empty_out = sb.validate_mesh_metrics(empty_metrics)
    ctx.check("empty mesh hard-fails with rolled_back", empty_out.ok is False and empty_out.verdict == "fail" and empty_out.rolled_back is True and empty_out.error_code == "empty_mesh", empty_out)
    empty_diff = sb.format_compact_diff("Empty", empty_metrics)
    ctx.check("empty compact diff keeps fail + rolled_back", empty_diff.get("ok") is False and empty_diff.get("verdict") == "fail" and empty_diff.get("rolled_back") is True and empty_diff.get("error_code") == "empty_mesh", empty_diff)

    ctx.check(
        "failed validation leaves target datablock untouched",
        obj.data.as_pointer() == target_ptr and obj.data.name == target_name and obj.data.get("keep_me") == "yes" and [m.name for m in obj.data.materials] == ["KeepMat"],
        (obj.data.name, obj.data.get("keep_me"), [m.name for m in obj.data.materials]),
    )

    after_bm = _box_bmesh(sz=1.5)
    after = _metrics_from_bmesh(sb, after_bm)
    after_bm.free()
    diff = sb.format_compact_diff("RollbackTarget", after, good)
    ctx.check("compact diff pass carries V/F deltas and WT", diff.get("ok") is True and diff.get("verdict") == "pass" and diff.get("rolled_back") is False and "V=8(+0)" in diff.get("summary", "") and "F=6(+0)" in diff.get("summary", "") and "WT=Y" in diff.get("summary", ""), diff)
    ctx.check("compact diff reports after bbox [1x1x1.5]", "[1x1x1.5]" in diff.get("summary", ""), diff.get("summary"))

    sheet_bm = bmesh.new()
    vs = [sheet_bm.verts.new((0.0, 0.0, 0.0)), sheet_bm.verts.new((1.0, 0.0, 0.0)), sheet_bm.verts.new((1.0, 1.0, 0.0)), sheet_bm.verts.new((0.0, 1.0, 0.0))]
    sheet_bm.faces.new(vs)
    sheet_bm.normal_update()
    sheet = _metrics_from_bmesh(sb, sheet_bm)
    sheet_bm.free()
    open_diff = sb.format_compact_diff("Sheet", sheet, None)
    ctx.check(
        "open mesh is degraded (not pass) with open_boundary warning",
        open_diff.get("ok") is True and open_diff.get("verdict") == "degraded" and open_diff.get("rolled_back") is False and any("open_boundary" in w for w in open_diff.get("warnings") or []) and "open_boundary" in open_diff.get("summary", ""),
        open_diff,
    )


def test_l1_to_l4_change_guards_block_and_allow(ctx):
    sb = _sandbox(ctx)
    coll = bpy.context.scene.collection
    receipt = {}
    obj = _commit_bm(sb, _box_bmesh(), "GuardTarget", coll, receipt=receipt)
    targets = (obj.name,)
    before_verts = len(obj.data.vertices)

    d1 = sb.evaluate_change_guard(sb.GuardContext(level="L1", target_objects=targets))
    ctx.check("L1 allows ordinary change", d1.allowed is True and d1.code is None and d1.requires_checkpoint is False, d1)
    d2 = sb.evaluate_change_guard(sb.GuardContext(level="L2", target_objects=targets))
    ctx.check("L2 allows but requires a checkpoint", d2.allowed is True and d2.requires_checkpoint is True, d2)
    d2c = sb.evaluate_change_guard(sb.GuardContext(level="L2", target_objects=targets, has_checkpoint=True))
    ctx.check("L2 with checkpoint needs no implicit checkpoint", d2c.allowed is True and d2c.requires_checkpoint is False, d2c)
    d3 = sb.evaluate_change_guard(sb.GuardContext(level="L3", target_objects=targets, destructive=True))
    ctx.check("L3 destructive without confirm is blocked", d3.allowed is False and d3.code == "destructive_confirmation_required", d3)
    d3d = sb.evaluate_change_guard(sb.GuardContext(level="L3", target_objects=targets, destructive=True, dry_run=True))
    ctx.check("L3 dry_run is preview-only allowed", d3d.allowed is True and d3d.dry_run_only is True, d3d)
    d3a = sb.evaluate_change_guard(sb.GuardContext(level="L3", target_objects=targets, destructive=True, allow_destructive=True))
    ctx.check("L3 allow_destructive permits the change", d3a.allowed is True and d3a.dry_run_only is False, d3a)
    locked = frozenset({obj.name})
    d_lock = sb.evaluate_change_guard(sb.GuardContext(level="L3", destructive=True, target_objects=targets, human_locked=locked))
    ctx.check("L4 human_locked wins over L3 and blocks", d_lock.allowed is False and d_lock.code == "human_locked" and d_lock.blocked_objects == targets, d_lock)
    d_edit = sb.evaluate_change_guard(sb.GuardContext(target_objects=targets, edit_mode_objects=frozenset({obj.name})))
    ctx.check("L4 edit_mode blocks", d_edit.allowed is False and d_edit.code == "human_edit_mode" and d_edit.blocked_objects == targets, d_edit)
    d_mod = sb.evaluate_change_guard(sb.GuardContext(target_objects=targets, human_modified=frozenset({obj.name})))
    ctx.check("L4 human_modified blocks", d_mod.allowed is False and d_mod.code == "human_modified" and d_mod.blocked_objects == targets, d_mod)
    d_other = sb.evaluate_change_guard(sb.GuardContext(target_objects=("OtherObject",), human_locked=locked))
    ctx.check("L4 lock only blocks the named target", d_other.allowed is True, d_other)
    ctx.check("blocked guards performed no write", len(obj.data.vertices) == before_verts and obj.name in bpy.data.objects, (len(obj.data.vertices), _object_names()))


# ───────────────────────── selectors ⇄ topo bridge ─────────────────────────


def test_poked_cylinder_selectors_keep_smooth_flag_semantics(ctx):
    sb = _sandbox(ctx)
    sel = _selectors(ctx)
    obj = _make_poked_cylinder("PokeCyl")
    me = obj.data
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.normal_update()
    top_faces = [f for f in bm.faces if len(f.verts) > 4 and f.normal.z > 0.5]
    ctx.require("cylinder has one top n-gon cap", len(top_faces) == 1, [len(f.verts) for f in bm.faces])
    bmesh.ops.poke(bm, faces=top_faces)
    bm.normal_update()
    # Deliberately do NOT call ensure_lookup_table/index_update: the selector
    # adapter must refresh stale lookup tables itself after topology edits.
    rim_edges, rim_res = sel.select_bmesh_edges(bm, "top_rim")
    ctx.check("top_rim selects 8 rim edges on live bmesh", len(rim_edges) == 8 and rim_res.empty is False, (len(rim_edges), rim_res))
    spoke_ids = sorted(e.index for e in bm.edges if len(e.link_faces) == 2 and all(f.normal.z > 0.9 for f in e.link_faces))
    ctx.check("poked cap has 8 coplanar spokes", len(spoke_ids) == 8, spoke_ids)
    rim_ids = sorted(e.index for e in rim_edges)
    ctx.check("top_rim is disjoint from the cap spokes", set(rim_ids).isdisjoint(spoke_ids), (rim_ids, spoke_ids))
    ctx.check("rim edges sit between top cap and side wall", all(len(e.link_faces) == 2 and any(abs(f.normal.z) < 0.5 for f in e.link_faces) for e in rim_edges), rim_ids)

    faces_rec, edges_rec = sel.snapshot_bmesh(bm)
    spokes_rec = [edges_rec[i] for i in spoke_ids]
    ctx.check("spokes are edge.smooth=True with ~0 dihedral", all(e.smooth for e in spokes_rec) and all(e.dihedral_deg is not None and abs(e.dihedral_deg) < 1e-3 for e in spokes_rec), [(e.index, e.smooth, e.dihedral_deg) for e in spokes_rec])
    legacy_picked, legacy_res = sel.select_bmesh_edges(bm, {"by": "sharp"})
    ctx.check("legacy {by:'sharp'} selects none of the smooth spokes", legacy_picked == [] and legacy_res.empty is True, ([e.index for e in legacy_picked], legacy_res.empty))
    sharp0_picked, _sharp0_res = sel.select_bmesh_edges(bm, "sharp:0")
    ctx.check("dihedral selector 'sharp:0' does include spokes (semantics differ)", set(spoke_ids) <= {e.index for e in sharp0_picked}, (spoke_ids, sorted(e.index for e in sharp0_picked)))

    marked = rim_edges[0]
    marked.smooth = False
    marked_id = marked.index
    sharp_picked, sharp_res = sel.select_bmesh_edges(bm, {"by": "sharp"})
    ctx.check("marking one rim sharp makes legacy sharp select exactly it", [e.index for e in sharp_picked] == [marked_id] and sharp_res.empty is False, ([e.index for e in sharp_picked], marked_id))
    marked.smooth = True
    bm.to_mesh(me)
    bm.free()
    me.update()

    geo = ctx.api("geo")
    r_empty = _call(geo, "extrude", objects=[obj.name], edges={"by": "sharp"}, distance=0.2, direction="Z")
    row = (r_empty.get("objects") or [{}])[0]
    ctx.check(
        "topo delegation: {by:'sharp'} with no marked edges fails loud (spokes not picked)",
        r_empty.get("ok") is False and r_empty.get("verdict") == "fail" and row.get("ok") is False and "edges 选择为空" in str(row.get("error")),
        r_empty,
    )

    bm2 = bmesh.new()
    bm2.from_mesh(me)
    bm2.normal_update()
    rim2 = [
        e for e in bm2.edges
        if len(e.link_faces) == 2
        and any(f.normal.z > 0.9 for f in e.link_faces)
        and any(abs(f.normal.z) < 0.5 for f in e.link_faces)
    ]
    ctx.require("found a rim edge to mark sharp", bool(rim2), len(bm2.edges))
    rim2[0].smooth = False
    bm2.to_mesh(me)
    bm2.free()
    me.update()
    r_bevel = _call(geo, "bevel_edges", objects=[obj.name], edges={"by": "sharp"}, offset=0.05, segments=1)
    row = (r_bevel.get("objects") or [{}])[0]
    ctx.check(
        "topo delegation: bevel {by:'sharp'} picks exactly the marked rim edge",
        r_bevel.get("ok") is True and r_bevel.get("verdict") == "pass" and row.get("ok") is True and row.get("edges") == 1 and int(row.get("faces_created") or 0) > 0,
        r_bevel,
    )


def test_topo_delegates_strings_combinators_and_legacy_face_dict(ctx):
    geo = ctx.api("geo")
    box = _call(geo, "box", name="SelBox", xr=[-1.0, 1.0], yr=[-1.0, 1.0], zr=[-1.0, 1.0])
    ctx.require("box created", box.get("ok") is True, box)
    faces0 = int((box.get("mesh_stats") or {}).get("faces") or 0)
    r_str = _call(geo, "extrude", objects=["SelBox"], faces="top", distance=0.5, direction="NORMAL")
    row = (r_str.get("objects") or [{}])[0]
    ctx.check("extrude accepts string selector 'top'", r_str.get("ok") is True and row.get("ok") is True and row.get("selected") == 1, r_str)
    ctx.check("extrude via string selector changed topology", int((r_str.get("mesh_stats") or {}).get("faces") or 0) > faces0, r_str.get("mesh_stats"))

    r_comb = _call(geo, "inset", objects=["SelBox"], faces={"and": ["top", {"by": "normal", "axis": "Z", "dot_min": 0.9}]}, thickness=0.1)
    row = (r_comb.get("objects") or [{}])[0]
    ctx.check("inset accepts {and:[string, legacy dict]}", r_comb.get("ok") is True and row.get("ok") is True and row.get("faces") == 1, r_comb)

    _call(geo, "box", name="EdgeBox", xr=[-1.0, 1.0], yr=[-1.0, 1.0], zr=[-1.0, 1.0])
    r_edge = _call(geo, "bevel_edges", objects=["EdgeBox"], edges={"and": ["vertical", {"by": "axis", "axis": "Z"}]}, offset=0.05, segments=1)
    row = (r_edge.get("objects") or [{}])[0]
    ctx.check("edge combinator {and:[vertical,{by:'axis'}]} selects 4 edges", r_edge.get("ok") is True and row.get("ok") is True and row.get("edges") == 4, r_edge)

    _call(geo, "box", name="NormalBox", xr=[-1.0, 1.0], yr=[-1.0, 1.0], zr=[-1.0, 1.0])
    r_norm = _call(geo, "extrude", objects=["NormalBox"], faces={"by": "normal", "axis": "Z"}, distance=0.25, direction="Z")
    row = (r_norm.get("objects") or [{}])[0]
    ctx.check("legacy {by:'normal'} keeps dot_min default 0.9 (1 face)", r_norm.get("ok") is True and row.get("ok") is True and row.get("selected") == 1, r_norm)


def test_selectors_bridge_rejects_out_of_range_index_with_legacy_wording(ctx):
    geo = ctx.api("geo")
    _call(geo, "box", name="RangeBox", xr=[-1.0, 1.0], yr=[-1.0, 1.0], zr=[-1.0, 1.0])
    r = _call(geo, "extrude", objects=["RangeBox"], faces=[999], distance=0.2)
    row = (r.get("objects") or [{}])[0]
    ctx.check(
        "out-of-range face index keeps legacy error wording",
        r.get("ok") is False and "faces.index=999 越界" in str(row.get("error")),
        r,
    )
    r_ring = _call(geo, "bevel_edges", objects=["RangeBox"], edges={"by": "ring", "from": 0}, offset=0.05)
    row = (r_ring.get("objects") or [{}])[0]
    ctx.check("ring edge dict is rejected by _pick_edges with ring wording", r_ring.get("ok") is False and "ring" in str(row.get("error")), r_ring)
