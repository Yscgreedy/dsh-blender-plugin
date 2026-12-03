# -*- coding: utf-8 -*-
"""Native E2E: edit-mode topology ops (#23a) and boolean -> fix_quads -> audit_mesh (#23b / #42)."""

from __future__ import annotations

import json

import bmesh
import bpy


def _call(api, op_name, **kw):
    raw = api["dispatch"](op_name, json.dumps(kw))
    return json.loads(raw) if isinstance(raw, str) else raw


def _step_detail(step, res):
    objs = res.get("objects") or []
    return json.dumps(
        {
            "step": step,
            "ok": res.get("ok"),
            "verdict": res.get("verdict"),
            "error": res.get("error"),
            "dropped_kwargs": res.get("dropped_kwargs"),
            "applied_objects": res.get("applied_objects"),
            "failed_objects": res.get("failed_objects"),
            "object_errors": [o.get("error") for o in objs if o.get("error")],
            "mesh_stats_before": res.get("mesh_stats_before"),
            "mesh_stats": res.get("mesh_stats"),
        },
        ensure_ascii=False,
    )


def _assert_topo_step(ctx, step, res, target_name, prev_faces=None, prev_verts=None):
    detail = _step_detail(step, res)
    ctx.check(f"{step}: ok is True", res.get("ok") is True, detail)
    ctx.check(f"{step}: no dropped_kwargs", not res.get("dropped_kwargs"), detail)
    before = res.get("mesh_stats_before") or {}
    after = res.get("mesh_stats") or {}
    ctx.check(f"{step}: has mesh_stats_before", isinstance(before, dict) and bool(before), detail)
    ctx.check(f"{step}: has mesh_stats", isinstance(after, dict) and bool(after), detail)
    ctx.check(f"{step}: rollback == snapshot_required", res.get("rollback") == "snapshot_required", detail)
    ctx.check(f"{step}: applied_objects covers target", res.get("applied_objects") == [target_name], detail)
    if prev_faces is not None:
        ctx.check(f"{step}: faces grew ({prev_faces} -> {after.get('faces')})", int(after.get("faces") or 0) > prev_faces, detail)
    if prev_verts is not None:
        ctx.check(f"{step}: verts grew ({prev_verts} -> {after.get('verts')})", int(after.get("verts") or 0) > prev_verts, detail)
    return int(after.get("faces") or 0), int(after.get("verts") or 0)


def _build_open_loops(name):
    me = bpy.data.meshes.new(name)
    ob = bpy.data.objects.new(name, me)
    bpy.context.scene.collection.objects.link(ob)
    bm = bmesh.new()
    left = [bm.verts.new((0.0, float(i), 0.0)) for i in range(4)]
    right = [bm.verts.new((2.0, float(i), 0.0)) for i in range(4)]
    for i in range(3):
        bm.edges.new((left[i], left[i + 1]))
        bm.edges.new((right[i], right[i + 1]))
    bm.to_mesh(me)
    bm.free()
    me.update()
    edges = list(me.edges)
    edges_a = sorted(i for i, e in enumerate(edges) if max(e.vertices) < 4)
    edges_b = sorted(i for i, e in enumerate(edges) if min(e.vertices) >= 4)
    return ob, edges_a, edges_b


def test_topology_edit_ops_pipeline(ctx):
    """Case 1: box -> loopcut -> extrude -> inset -> bevel_edges -> knife_cut (+ bridge_loops)."""
    geo = ctx.api("geo")
    audit = ctx.api("audit")

    box = _call(geo, "box", name="TopoBox", xr=[-1.0, 1.0], yr=[-1.0, 1.0], zr=[-1.0, 1.0])
    ctx.require("box created", box.get("ok") is True, box)
    faces = int((box.get("mesh_stats") or {}).get("faces") or 0)
    verts = int((box.get("mesh_stats") or {}).get("verts") or 0)

    r_loop = _call(geo, "loopcut", objects=["TopoBox"], edge=0, cuts=1)
    faces, verts = _assert_topo_step(ctx, "loopcut", r_loop, "TopoBox", prev_faces=faces)

    r_ext = _call(geo, "extrude", objects=["TopoBox"], faces={"by": "normal", "axis": "Z", "dot_min": 0.9}, distance=0.5)
    faces, verts = _assert_topo_step(ctx, "extrude", r_ext, "TopoBox", prev_faces=faces)

    r_ins = _call(geo, "inset", objects=["TopoBox"], faces={"by": "normal", "axis": "Z", "dot_min": 0.9}, thickness=0.1)
    faces, verts = _assert_topo_step(ctx, "inset", r_ins, "TopoBox", prev_faces=faces)

    r_bev = _call(geo, "bevel_edges", objects=["TopoBox"], edges={"by": "axis", "axis": "Z"}, offset=0.05, segments=2)
    faces, verts = _assert_topo_step(ctx, "bevel_edges", r_bev, "TopoBox", prev_verts=verts)

    r_kni = _call(geo, "knife_cut", objects=["TopoBox"], plane={"point": [0.0, 0.0, 0.25], "normal": "Z"}, fill=True)
    _assert_topo_step(ctx, "knife_cut", r_kni, "TopoBox", prev_faces=faces)

    a = _call(audit, "mesh", objects=["TopoBox"], summary_only=True)
    totals = a.get("totals") or {}
    ctx.check("TopoBox final audit pass", a.get("state") == "pass" and totals.get("degenerate_faces") == 0 and totals.get("nonmanifold_edges") == 0, a)

    _bridge_ob, edges_a, edges_b = _build_open_loops("TopoBridge")
    r_br = _call(geo, "bridge_loops", objects=["TopoBridge"], edges_a=edges_a, edges_b=edges_b, segments=2)
    _assert_topo_step(ctx, "bridge_loops", r_br, "TopoBridge", prev_faces=0)


def test_boolean_fix_quads_and_audit_control(ctx):
    """Case 2: boolean DIFFERENCE + triangulate/degenerate sliver -> control audit fail -> fix_quads -> audit pass."""
    geo = ctx.api("geo")
    fix = ctx.api("fix")
    audit = ctx.api("audit")

    b = _call(geo, "box", name="BoolPart", xr=[-1.0, 1.0], yr=[-1.0, 1.0], zr=[-1.0, 1.0])
    c = _call(geo, "cyl", name="BoolCutter", p0=[0.0, 0.0, -1.5], p1=[0.0, 0.0, 1.5], r=0.5, segs=16)
    ctx.require("bool box created", b.get("ok") is True, b)
    ctx.require("bool cyl created", c.get("ok") is True, c)

    bl = _call(geo, "boolean", target="BoolPart", cutter="BoolCutter", op="DIFFERENCE")
    ctx.require("boolean DIFFERENCE ok", bl.get("ok") is True, bl)

    ob = bpy.data.objects["BoolPart"]
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    bmesh.ops.triangulate(bm, faces=list(bm.faces))
    bm.faces.ensure_lookup_table()
    # Collapse one edge of the smallest triangle to create real degenerate sliver faces on the closed boolean mesh.
    sliver = min(bm.faces, key=lambda f: f.calc_area())
    sliver.verts[1].co = sliver.verts[0].co.copy()
    bm.normal_update()
    bm.to_mesh(ob.data)
    bm.free()
    ob.data.update()

    # Control: without fix_quads cleanup, audit_mesh must NOT pass.
    before_audit = _call(audit, "mesh", objects=["BoolPart"], summary_only=True)
    before_totals = before_audit.get("totals") or {}
    ctx.check(
        "control: uncleaned boolean fails audit_mesh",
        before_audit.get("state") != "pass" and int(before_totals.get("degenerate_faces") or 0) > 0,
        before_audit,
    )

    # Cleanup + inline re-audit via fix_quads.
    fq = _call(fix, "quads", objects=["BoolPart"])
    fq_totals = (fq.get("audit") or {}).get("totals") or {}
    row = (fq.get("objects") or [{}])[0]
    poly_before = row.get("poly_before") or {}
    poly_after = row.get("poly_after") or {}
    ctx.check("fix_quads ok == True", fq.get("ok") is True, fq)
    ctx.check("fix_quads verdict == pass", fq.get("verdict") == "pass", fq)
    ctx.check("fix_quads audit_state == pass", fq.get("audit_state") == "pass", fq)
    ctx.check("fix_quads degenerate_faces == 0", fq_totals.get("degenerate_faces") == 0, fq_totals)
    ctx.check("fix_quads nonmanifold_edges == 0", fq_totals.get("nonmanifold_edges") == 0, fq_totals)
    ctx.check(
        "fix_quads reduced tris and produced quads",
        int(poly_after.get("tris") or 0) < int(poly_before.get("tris") or 0)
        and int(poly_after.get("quads") or 0) > int(poly_before.get("quads") or 0),
        {"poly_before": poly_before, "poly_after": poly_after},
    )

    # Also verify single-step fix_tris_to_quads on a clean triangulated boolean mesh.
    _call(geo, "box", name="BoolTris", xr=[-1.0, 1.0], yr=[-1.0, 1.0], zr=[-1.0, 1.0])
    _call(geo, "cyl", name="BoolTrisCutter", p0=[0.0, 0.0, -1.5], p1=[0.0, 0.0, 1.5], r=0.45, segs=16)
    bl2 = _call(geo, "boolean", target="BoolTris", cutter="BoolTrisCutter", op="DIFFERENCE")
    ctx.require("BoolTris boolean ok", bl2.get("ok") is True, bl2)
    ob2 = bpy.data.objects["BoolTris"]
    bm2 = bmesh.new()
    bm2.from_mesh(ob2.data)
    bmesh.ops.triangulate(bm2, faces=list(bm2.faces))
    bm2.to_mesh(ob2.data)
    bm2.free()
    ob2.data.update()

    ft = _call(fix, "tris_to_quads", objects=["BoolTris"])
    ft_row = (ft.get("objects") or [{}])[0]
    ctx.check("fix_tris_to_quads ok == True", ft.get("ok") is True, ft)
    ctx.check("fix_tris_to_quads audit_state == pass", ft.get("audit_state") == "pass", ft)
    ctx.check(
        "fix_tris_to_quads converted tris to quads",
        int((ft_row.get("poly_after") or {}).get("tris") or 0) < int((ft_row.get("poly_before") or {}).get("tris") or 0)
        and int((ft_row.get("poly_after") or {}).get("quads") or 0) > int((ft_row.get("poly_before") or {}).get("quads") or 0),
        ft_row,
    )
