# -*- coding: utf-8 -*-
"""上游整合 A2 UV 自检（原 upstream_integration_selftest.py 拆分）.

Split from the archived upstream_integration_selftest.py by T11a; T11b.8 runs it through
the native runner. The support module binds K and the original helper names to ctx.
"""
from __future__ import annotations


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


def test_uv_stats_measures_offset_islands_without_including_origin(ctx):
    uv = ctx.api("uv")
    mesh = bpy.data.meshes.new(PREFIX + "offset_island")
    mesh.from_pydata([(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)], [], [(0, 1, 2, 3)])
    obj = bpy.data.objects.new(PREFIX + "offset_island", mesh)
    bpy.context.scene.collection.objects.link(obj)
    layer = mesh.uv_layers.new(name="Offset")
    for du, dv, outside in ((0, 0, 0), (2, 3, 4), (-3, -2, 4)):
        coords = [(0.25, 0.125), (0.75, 0.125), (0.75, 0.625), (0.25, 0.625)]
        for loop_index, (u, v) in zip(mesh.polygons[0].loop_indices, coords):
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
