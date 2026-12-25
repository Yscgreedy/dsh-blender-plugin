# -*- coding: utf-8 -*-
"""上游整合 A2 UV 自检（原 upstream_integration_selftest.py 拆分）.

Split from the archived upstream_integration_selftest.py by T11a; T11b.8 runs it through
the native runner. The support module binds K and the original helper names to ctx.
"""
from __future__ import annotations


import json
import math

import bmesh
import bpy

import support as U
from support import PREFIX, api, chk



def t_uv():
    me = bpy.data.meshes.new(PREFIX + "box")
    ob = bpy.data.objects.new(PREFIX + "box", me)
    bpy.context.scene.collection.objects.link(ob)
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bm.to_mesh(me)
    bm.free()
    r = api("uv")("smart_project", {"objects": [ob.name], "angle_limit": 66, "island_margin": 0.01})
    row = r["objects"][0]
    chk("uv_smart_project 产出 UV 且零面积面=0",
        r.get("ok") and row.get("uv_layers") and row.get("degenerate_uv_faces") == 0, row)
    chk("uv_unwrap 传错 method 回允许列表",
        "allowed" in api("uv")("unwrap", {"objects": [ob.name], "method": "NOT_A_METHOD"}))
    st = api("uv")("stats", {"objects": [ob.name]})
    chk("uv_stats 判据（有层 + 零面积=0 ⇒ ok）", st.get("ok") is True, st.get("objects"))



def test_uv(ctx):
    U.bind(ctx)
    U.run([t_uv], "上游整合 A2 UV 自检（原 upstream_integration_selftest.py 拆分）")


def _uv_quad(name):
    mesh = bpy.data.meshes.new(PREFIX + name)
    mesh.from_pydata([(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)], [], [(0, 1, 2, 3)])
    obj = bpy.data.objects.new(PREFIX + name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj, mesh.uv_layers.new(name="Offset")


def test_uv_stats_measures_offset_islands_without_including_origin(ctx):
    uv = ctx.api("uv")
    obj, layer = _uv_quad("offset_island")
    for du, dv, outside in ((0, 0, 0), (2, 3, 4), (-3, -2, 4)):
        coords = [(0.25, 0.125), (0.75, 0.125), (0.75, 0.625), (0.25, 0.625)]
        for loop_index, (u, v) in zip(obj.data.polygons[0].loop_indices, coords):
            layer.data[loop_index].uv = (u + du, v + dv)
        result = ctx.call(uv, "stats", objects=[obj.name])
        row = result["objects"][0]
        ctx.check("UV bounds use actual extrema in the base or offset tile",
                  row["uv_bbox"] == [0.25 + du, 0.125 + dv, 0.75 + du, 0.625 + dv], row)
        ctx.check("UV extents stay invariant under whole-tile translation",
                  row["uv_width"] == 0.5 and row["uv_height"] == 0.5, row)
        ctx.check("translation does not change degeneracy, but loops outside the base tile remain counted",
                  result.get("ok") and row["degenerate_uv_faces"] == 0
                  and row["loops_outside_0_1"] == outside, row)



def test_uv_stats_reports_nonfinite_uv_without_invalid_json(ctx):
    obj, layer = _uv_quad("invalid_uv")
    loops = list(obj.data.polygons[0].loop_indices)
    for loop_index, v in zip(loops, (0.125, 0.125, 0.625, 0.625)):
        layer.data[loop_index].uv = (float("nan"), v)
    ctx.require("Blender fixture retains the nonfinite U coordinate",
                all(math.isnan(layer.data[loop_index].uv[0]) for loop_index in loops))

    def reject_nonstandard_number(token):
        raise ValueError("Nonstandard number in UV statistics JSON: " + token)

    result = json.loads(ctx.api("uv")["stats"](objects=[obj.name]), parse_constant=reject_nonstandard_number)
    row = result["objects"][0]
    ctx.check("nonfinite UV gets a structured failed row instead of an invented bbox",
              result.get("ok") is False and row.get("ok") is False and row.get("reason") == "nonfinite_uv"
              and row.get("loop_index") == loops[0]
              and all(key not in row for key in ("uv_bbox", "uv_width", "uv_height")), row)


def _set_uv(obj, coords):
    layer = obj.data.uv_layers.active
    for loop, uv in zip(obj.data.loops, coords, strict=True):
        layer.data[loop.index].uv = uv


def _density_report(ctx, objects, **kwargs):
    def reject_nonstandard_number(token):
        raise ValueError("Nonstandard density JSON number: " + token)

    return json.loads(ctx.api("uv")["dispatch"]("stats", json.dumps({
        "objects": [obj.name for obj in objects],
        **kwargs,
    })), parse_constant=reject_nonstandard_number)


def test_uv_density_default_stats_contract(ctx):
    obj, _layer = _uv_quad("default_stats")
    _set_uv(obj, [(0, 0), (1, 0), (1, 1), (0, 1)])
    result = _density_report(ctx, [obj])
    ctx.require("default uv_stats payload is unchanged", result == {
        "ok": True, "objects": [{
            "name": obj.name, "uv_layers": ["Offset"], "has_uv": True, "loops": 4,
            "uv_bbox": [0.0, 0.0, 1.0, 1.0], "uv_width": 1.0, "uv_height": 1.0,
            "degenerate_uv_faces": 0, "faces": 1, "loops_outside_0_1": 0, "ok": True,
        }], "note": "judge 口径：有 UV 层 且 零面积 UV 面为 0 才算 ok",
    }, result)


def test_uv_density_world_area_rectangular_and_cross_object_ratio(ctx):
    a, _ = _uv_quad("density_high")
    b, _ = _uv_quad("density_low")
    c, _ = _uv_quad("density_world_scale")
    square = [(0, 0), (1, 0), (1, 1), (0, 1)]
    _set_uv(a, square)
    # A mirrored/offset UV tile must still have a positive texel area.
    _set_uv(b, [(2.25, -3), (2, -3), (2, -2.75), (2.25, -2.75)])
    _set_uv(c, square)
    a.scale = (2.0, 0.5, 7.0)
    c.scale = (3.0, 2.0, 0.5)
    c.rotation_euler = (0.4, 0.2, -0.3)
    c.location = (1.0e6, -1.0e6, 3.0)
    bpy.context.scene.unit_settings.scale_length = 0.01
    bpy.context.view_layer.objects.active = a
    a.select_set(True)
    bpy.context.view_layer.update()
    before = (ctx.scene_snapshot(), tuple(a.scale), tuple(c.matrix_world[3]),
              [tuple(v.uv) for v in a.data.uv_layers.active.data],
              [o.name for o in bpy.context.selected_objects])
    result = _density_report(ctx, [a, b, c], texture_size=[1024, 512], max_density_ratio=2.0)
    ctx.require("opt-in density result is present", "texel_density" in result, result)
    by_name = {r["name"]: r["texel_density"] for r in result["objects"]}
    expected = math.sqrt(1024 * 512) / float(bpy.context.scene.unit_settings.scale_length)
    ctx.check("nonuniform scale uses actual world XY area, not local area or 3D volume",
              math.isclose(by_name[a.name]["mean_px_per_m"], expected, rel_tol=1e-6)
              and math.isclose(by_name[c.name]["mean_px_per_m"], expected / math.sqrt(6), rel_tol=1e-6),
              by_name)
    ctx.check("mirrored/offset quarter-scale UV yields one quarter linear density",
              math.isclose(by_name[b.name]["mean_px_per_m"], expected / 4, rel_tol=1e-6), by_name)
    ctx.check("rectangular texture and metric scale, all six triangles measured",
              all(row["valid_triangles"] == row["total_triangles"] == 2
                  and row["stretch_ratio"] < 1.000001 for row in by_name.values())
              and result["texel_density"]["valid_objects"] == 3, result)
    density = result["texel_density"]
    ctx.check("cross-object ratio four is a failed gate, with measured high object named",
              result["ok"] is False and density["verdict"] == "fail"
              and math.isclose(density["cross_object_ratio"], 4.0, rel_tol=1e-6)
              and density["above_lowest_objects"] == [a.name], density)
    after = (ctx.scene_snapshot(), tuple(a.scale), tuple(c.matrix_world[3]),
             [tuple(v.uv) for v in a.data.uv_layers.active.data],
             [o.name for o in bpy.context.selected_objects])
    ctx.check("measurement does not change topology, object state, UVs or selection", after == before, after)
    ok = _density_report(ctx, [a, b, c], texture_size=[1024, 512], max_density_ratio=4.1)
    ctx.check("above-threshold-only comparison allows a valid positive control",
              ok["ok"] is True and ok["texel_density"]["verdict"] == "pass"
              and not ok["texel_density"]["above_lowest_objects"], ok)


def test_uv_density_flags_local_stretch_and_partial_coverage(ctx):
    mesh = bpy.data.meshes.new(PREFIX + "density_two_triangles")
    mesh.from_pydata([(0, 0, 0), (1, 0, 0), (0, 1, 0),
                      (2, 0, 0), (3, 0, 0), (2, 1, 0)], [], [(0, 1, 2), (3, 4, 5)])
    obj = bpy.data.objects.new(PREFIX + "density_two_triangles", mesh)
    bpy.context.scene.collection.objects.link(obj)
    mesh.uv_layers.new(name="Density")
    _set_uv(obj, [(0, 0), (1, 0), (0, 1), (0, 0), (0.25, 0), (0, 0.25)])
    result = _density_report(ctx, [obj], texture_size=[1024, 512], max_density_ratio=2)
    ctx.require("per-object density included", "texel_density" in result, result)
    row = result["objects"][0]["texel_density"]
    full = math.sqrt(1024 * 512)
    expected = full * math.sqrt((1 + 1 / 16) / 2)
    ctx.check("area-ratio mean and interpolated triangle percentiles are explicit",
              math.isclose(row["mean_px_per_m"], expected, rel_tol=1e-6)
              and math.isclose(row["p10_px_per_m"], full * 0.325, rel_tol=1e-6)
              and math.isclose(row["p90_px_per_m"], full * 0.925, rel_tol=1e-6), row)
    ctx.check("within-object density spread fails even without another object",
              row["verdict"] == "fail" and math.isclose(row["stretch_ratio"], 4.0, rel_tol=1e-6)
              and result["texel_density"]["stretched_objects"] == [obj.name]
              and result["ok"] is False, result)
    _set_uv(obj, [(0, 0), (1, 0), (0, 1), (0, 0), (0, 0), (0, 0)])
    partial = _density_report(ctx, [obj], texture_size=[1024, 512])
    rec = partial["objects"][0]["texel_density"]
    ctx.check("a valid triangle plus a collapsed UV triangle is degraded, not a pass",
              rec["valid_triangles"] == 1 and rec["total_triangles"] == 2
              and rec["invalid"]["degenerate_uv"] == 1 and rec["verdict"] == "degraded"
              and math.isclose(rec["mean_px_per_m"], full, rel_tol=1e-6)
              and partial["texel_density"]["cross_object_ratio"] is None
              and partial["ok"] is False, partial)


def test_uv_density_missing_degenerate_nonfinite_and_invalid_parameters(ctx):
    good, _ = _uv_quad("density_valid")
    missing, missing_layer = _uv_quad("density_missing")
    flat, _ = _uv_quad("density_flat_uv")
    nan, _ = _uv_quad("density_nan_uv")
    zero, _ = _uv_quad("density_zero_world_area")
    square = [(0, 0), (1, 0), (1, 1), (0, 1)]
    for obj in (good, zero):
        _set_uv(obj, square)
    missing.data.uv_layers.remove(missing_layer)
    _set_uv(flat, [(0, 0)] * 4)
    _set_uv(nan, [(float("nan"), 0)] * 4)
    zero.scale = (0, 1, 1)
    bpy.context.view_layer.update()
    result = _density_report(ctx, [good, missing, flat, nan, zero], texture_size=[1024, 512])
    ctx.require("density invalid controls return structured JSON", "texel_density" in result, result)
    rows = {r["name"]: r["texel_density"] for r in result["objects"]}
    for obj, reason in ((missing, "missing_uv"), (flat, "degenerate_uv"),
                        (nan, "nonfinite_uv"), (zero, "degenerate_world")):
        row = rows[obj.name]
        ctx.check("invalid source has no invented density: " + reason,
                  row["verdict"] == "degraded" and row["valid_triangles"] == 0
                  and row["total_triangles"] == 2 and row["invalid"][reason] == 2
                  and all(row[key] is None for key in ("mean_px_per_m", "p10_px_per_m",
                                                        "p90_px_per_m", "stretch_ratio")), row)
    ctx.check("mixed valid and invalid objects cannot attest a cross-object ratio",
              result["ok"] is False and result["texel_density"]["verdict"] == "degraded"
              and result["texel_density"]["valid_objects"] == 1
              and result["texel_density"]["cross_object_ratio"] is None, result)
    for bad in ([0, 512], [True, 512], [512.5, 512], [512], "1024x512"):
        report = _density_report(ctx, [good], texture_size=bad)
        ctx.check("invalid texture size is rejected: " + str(bad),
                  report.get("ok") is False and "error" in report, report)
    ratio = _density_report(ctx, [good], texture_size=[1024, 512], max_density_ratio=0.5)
    ctx.check("ratio threshold below one is rejected", ratio.get("ok") is False and "error" in ratio, ratio)
    ratio_only = _density_report(ctx, [good], max_density_ratio=2)
    ctx.check("a threshold without explicit texture size is rejected",
              ratio_only.get("ok") is False and "error" in ratio_only, ratio_only)



def test_uv_density_does_not_override_failed_polygon_gate(ctx):
    bow, _ = _uv_quad("density_crossing_uv")
    good, _ = _uv_quad("density_other_valid")
    # Nonuniform triangle world areas and bow-tie UVs with canceling signed
    # polygon area: triangle-level density alone is insufficient for a UV gate.
    bow.data.vertices[1].co.x = 3.0
    bow.data.update()
    _set_uv(bow, [(0, 0), (1, 1), (0, 1), (1, 0)])
    _set_uv(good, [(0, 0), (1, 0), (1, 1), (0, 1)])
    bpy.context.view_layer.update()
    result = _density_report(ctx, [bow, good], texture_size=[1024, 512], max_density_ratio=1.1)
    ctx.require("bow-tie UV control reaches the density code", "texel_density" in result, result)
    uv_row = result["objects"][0]
    density = uv_row["texel_density"]
    ctx.check("invalid polygon cannot contribute to a complete cross-object density gate",
              uv_row["ok"] is False and uv_row["degenerate_uv_faces"] == 1
              and density["valid_triangles"] == density["total_triangles"] == 2
              and density["stretch_ratio"] > 1.1 and density["verdict"] == "degraded"
              and result["texel_density"]["valid_objects"] == 1
              and result["texel_density"]["cross_object_ratio"] is None
              and result["ok"] is False, result)
