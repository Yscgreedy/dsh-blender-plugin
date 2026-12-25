# -*- coding: utf-8 -*-
"""DSH UV 四件套 —— 交付带贴图的 OBJ/MTL 就必须有 UV（unwrap / smart_project）。

ops：
    blender_op(op="uv_stats",        args={objects:["Body"]})                     # 只读
    blender_op(op="uv_smart_project",args={objects:["Body"], angle_limit:66, island_margin:0.02})
    blender_op(op="uv_unwrap",       args={objects:["Body"], method:"SLIM", margin:0.001})
    blender_op(op="uv_project",      args={objects:["Body"], type:"CUBE"})
    blender_op(op="uv_pack",         args={objects:["Body"], margin:0.002, rotate:true})
    blender_op(op="uv_selftest")

**枚举不猜**：unwrap 的 method / pack 的 shape_method 都从算子的 RNA 枚举里取候选，传错值时报
"允许值 [..]"，而不是让 Blender 抛一句看不懂的错。
**副作用**：UV 算子要进 EDIT 模式并全选面 —— 本模块在 finally 里恢复原对象/原模式/原选择。
"""
import json
import math

import bpy

UV_VERSION = 1


from dsh_kernel_boot import kernel_or_none, require_kit
_KIT = require_kit("uv_tools")


_j = _KIT.j  # 内核 JSON 序列化（ensure_ascii=False）
def _num(v, name, lo=None, hi=None, default=None):
    if v is None:
        if default is None:
            raise ValueError("%s 必填" % name)
        return float(default)
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValueError("%s 需要数字，收到 %r" % (name, v))
    f = float(v)
    if not math.isfinite(f):
        raise ValueError("%s 必须是有限数（NaN/Inf 会写坏 .blend）" % name)
    if lo is not None and f < lo:
        raise ValueError("%s=%g 小于下限 %g" % (name, f, lo))
    if hi is not None and f > hi:
        raise ValueError("%s=%g 大于上限 %g" % (name, f, hi))
    return f


def _objs(objects=None, scope="ACTIVE"):
    if objects:
        names = [objects] if isinstance(objects, str) else list(objects)
        out = []
        for n in names:
            ob = bpy.data.objects.get(str(n))
            if ob is None:
                raise ValueError("对象不存在：%s" % n)
            if ob.type != "MESH":
                raise ValueError("%s 不是 mesh（type=%s）" % (n, ob.type))
            out.append(ob)
        if not out:
            raise ValueError("objects 为空")
        return out
    sc = str(scope or "ACTIVE").upper()
    if sc == "ACTIVE":
        ob = bpy.context.view_layer.objects.active
        if ob is None or ob.type != "MESH":
            raise ValueError("没有活动的 mesh 对象")
        return [ob]
    if sc == "SELECTED":
        sel = [o for o in bpy.context.selected_objects if o.type == "MESH"]
        if not sel:
            raise ValueError("没有选中的 mesh")
        return sel
    if sc == "VISIBLE":
        vis = [o for o in bpy.context.view_layer.objects if o.type == "MESH" and o.visible_get()]
        if not vis:
            raise ValueError("没有可见 mesh")
        return vis
    if sc == "ALL":
        allm = [o for o in bpy.data.objects if o.type == "MESH"]
        if not allm:
            raise ValueError("场景里没有 mesh")
        return allm
    raise ValueError("未知 scope：%s" % scope)


def _enum_items(path, prop):
    """从算子 RNA 里取枚举候选（不猜参数值 —— 版本间枚举会变）。"""
    try:
        op = bpy.ops
        for k in path.split("."):
            op = getattr(op, k)
        rna = op.get_rna_type()
        items = [it.identifier for it in rna.properties[prop].enum_items]
        default = getattr(rna.properties[prop], "default", None)
        return items, default
    except Exception:
        return [], None


def _view_ctx():
    for w in bpy.context.window_manager.windows:
        if w.screen is None:
            continue
        for a in w.screen.areas:
            if a.type == "VIEW_3D":
                reg = next((r for r in a.regions if r.type == "WINDOW"), None)
                if reg is not None:
                    return w, a, reg
    return None, None, None


def _with_edit(ob, fn):
    """进 EDIT + 全选面跑 fn()，无论成败都恢复原对象/模式/选择。"""
    prev_active = bpy.context.view_layer.objects.active
    prev_mode = prev_active.mode if prev_active else None
    prev_sel = list(bpy.context.selected_objects)
    try:
        for o in bpy.context.selected_objects:
            o.select_set(False)
        ob.select_set(True)
        bpy.context.view_layer.objects.active = ob
        if ob.mode != "EDIT":
            bpy.ops.object.mode_set(mode="EDIT")
        bpy.ops.mesh.select_all(action="SELECT")
        win, ar, reg = _view_ctx()
        if win and ar and reg:
            with bpy.context.temp_override(window=win, screen=win.screen, area=ar, region=reg):
                return fn()
        return fn()
    finally:
        try:
            if ob.mode != "OBJECT":
                bpy.ops.object.mode_set(mode="OBJECT")
        except Exception:
            pass
        try:
            for o in bpy.context.selected_objects:
                o.select_set(False)
            for o in prev_sel:
                try:
                    o.select_set(True)
                except Exception:
                    pass
            if prev_active is not None:
                bpy.context.view_layer.objects.active = prev_active
            if prev_mode and prev_mode != "OBJECT" and prev_active is not None:
                bpy.ops.object.mode_set(mode=prev_mode)
        except Exception:
            pass


def _uv_stats_one(ob):
    me = ob.data
    layers = [l.name for l in me.uv_layers]
    rec = {"name": ob.name, "uv_layers": layers, "has_uv": bool(layers), "loops": len(me.loops)}
    if not layers:
        return rec
    uvl = me.uv_layers.active
    if uvl is None:
        return rec
    bounds = [math.inf, math.inf, -math.inf, -math.inf]
    degenerate = 0
    outside = 0
    n = 0
    for p in me.polygons:
        area = 0.0
        pts = []
        for li in p.loop_indices:
            u, v = map(float, uvl.data[li].uv)
            if not (math.isfinite(u) and math.isfinite(v)):
                return dict(rec, ok=False, reason="nonfinite_uv", loop_index=int(li), error="UV 坐标必须是有限数")
            pts.append((u, v))
            bounds[0] = min(bounds[0], u)
            bounds[1] = min(bounds[1], v)
            bounds[2] = max(bounds[2], u)
            bounds[3] = max(bounds[3], v)
            if u < -1e-6 or u > 1 + 1e-6 or v < -1e-6 or v > 1 + 1e-6:
                outside += 1
        for i in range(len(pts)):
            x1, y1 = pts[i]
            x2, y2 = pts[(i + 1) % len(pts)]
            area += x1 * y2 - x2 * y1
        if abs(area) * 0.5 <= 1e-12:
            degenerate += 1
        n += 1
    if not n:
        bounds = [0.0] * 4
    min_u, min_v, max_u, max_v = bounds
    rec.update({"uv_bbox": [round(x, 6) for x in bounds], "uv_width": round(max_u - min_u, 6),
                "uv_height": round(max_v - min_v, 6),
                "degenerate_uv_faces": degenerate, "faces": n,
                "loops_outside_0_1": outside})
    rec["ok"] = bool(layers) and degenerate == 0
    if degenerate:
        rec["hint"] = "有零面积 UV 面：先 uv_unwrap 或 uv_smart_project 重展"
    return rec


def _world_triangle_area(mesh, tri, linear, scale_length):
    # Stored vertex differences transformed in double precision: translation,
    # rotations, nonuniform/negative scale and parent shear all work in world units.
    a, b, c = (mesh.vertices[i].co for i in tri.vertices)
    edges = [tuple(scale_length * sum(float(row[j]) * (float(v[j]) - float(a[j])) for j in range(3))
                   for row in linear) for v in (b, c)]
    (x, y, z), (u, v, w) = edges
    return 0.5 * math.hypot(y * w - z * v, z * u - x * w, x * v - y * u)


def _percentile(sorted_values, q):
    pos = (len(sorted_values) - 1) * q
    i = int(pos)
    return sorted_values[i] + (sorted_values[min(i + 1, len(sorted_values) - 1)]
                               - sorted_values[i]) * (pos - i)


def _texel_density_one(ob, pixel_area, scale_length, max_ratio):
    mesh = ob.data
    layer = mesh.uv_layers.active
    invalid = dict.fromkeys(("missing_uv", "nonfinite_uv", "degenerate_uv",
                             "nonfinite_world", "degenerate_world", "nonfinite_density"), 0)
    result = {"verdict": "degraded", "valid_triangles": 0, "total_triangles": 0,
              "invalid": invalid, "mean_px_per_m": None, "p10_px_per_m": None,
              "p90_px_per_m": None, "stretch_ratio": None}
    if ob.mode == "EDIT":
        result["reason"] = "edit_mode_mesh_not_synced"
        return result
    mesh.calc_loop_triangles()
    total = len(mesh.loop_triangles)
    result["total_triangles"] = total
    if layer is None:
        invalid["missing_uv"] = total
        result["reason"] = "missing_uv"
        return result
    if not total:
        result["reason"] = "no_triangles"
        return result
    linear = ob.matrix_world.to_3x3()
    densities = []
    uv_sum = world_sum = 0.0
    for tri in mesh.loop_triangles:
        coords = [tuple(map(float, layer.data[i].uv)) for i in tri.loops]
        if not all(math.isfinite(ch) for uv in coords for ch in uv):
            invalid["nonfinite_uv"] += 1
            continue
        (u0, v0), (u1, v1), (u2, v2) = coords
        uv_area = abs((u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)) * 0.5
        if uv_area <= 0:
            invalid["degenerate_uv"] += 1
            continue
        world_area = _world_triangle_area(mesh, tri, linear, scale_length)
        if not math.isfinite(world_area):
            invalid["nonfinite_world"] += 1
            continue
        if world_area <= 0:
            invalid["degenerate_world"] += 1
            continue
        density = math.sqrt(uv_area * pixel_area / world_area)
        if not math.isfinite(density) or density <= 0:
            invalid["nonfinite_density"] += 1
            continue
        densities.append(density)
        uv_sum += uv_area
        world_sum += world_area
    result["valid_triangles"] = len(densities)
    if not densities:
        result["reason"] = "no_valid_triangles"
        return result
    densities.sort()
    mean = math.sqrt(uv_sum * pixel_area / world_sum)
    stretch = densities[-1] / densities[0]
    if not (math.isfinite(mean) and mean > 0 and math.isfinite(stretch)):
        result["reason"] = "nonfinite_density_summary"
        return result
    result.update(mean_px_per_m=mean, p10_px_per_m=_percentile(densities, 0.10),
                  p90_px_per_m=_percentile(densities, 0.90), stretch_ratio=stretch)
    if len(densities) != total:
        result["reason"] = "partial_triangles"
    else:
        result["verdict"] = "fail" if stretch > max_ratio else "pass"
    return result


def _add_texel_density(result, objects, texture_size, max_density_ratio):
    if not isinstance(texture_size, (tuple, list)) or len(texture_size) != 2:
        raise ValueError("texture_size 需要 [width_px, height_px]")
    dims = [_num(v, "texture_size", 1, 65536) for v in texture_size]
    if not all(v.is_integer() for v in dims):
        raise ValueError("texture_size 需要正整数像素尺寸")
    max_ratio = _num(max_density_ratio, "max_density_ratio", 1, default=2)
    scene_scale = _num(bpy.context.scene.unit_settings.scale_length, "scale_length", 0)
    if scene_scale <= 0:
        raise ValueError("scale_length 必须大于 0")
    width, height = map(int, dims)
    density_rows = []
    for ob, row in zip(objects, result["objects"]):
        density = _texel_density_one(ob, width * height, scene_scale, max_ratio)
        # A valid triangle estimate is not a substitute for the existing
        # polygon UV gate (e.g. a degenerate UV polygon with mixed triangles).
        if not row.get("ok") and density["verdict"] != "degraded":
            density["verdict"] = "degraded"
            density["reason"] = "uv_stats_invalid"
        row["texel_density"] = density
        density_rows.append((ob.name, density))
    valid = [(name, row["mean_px_per_m"]) for name, row in density_rows
             if row["verdict"] != "degraded" and row["mean_px_per_m"] is not None]
    complete = len(valid) == len(objects)
    stretched = [name for name, row in density_rows if row["verdict"] == "fail"]
    ratio = None
    above_lowest = []
    if complete and len(valid) >= 2:
        lo = min(value for _, value in valid)
        ratio = max(value for _, value in valid) / lo
        if not math.isfinite(ratio):
            ratio, complete = None, False
        else:
            above_lowest = [name for name, value in valid if value / lo > max_ratio]
    verdict = "fail" if stretched or above_lowest else ("pass" if complete else "degraded")
    result["texel_density"] = {
        "texture_size": [width, height], "unit": "px/m",
        "scale_length": scene_scale, "max_density_ratio": max_ratio,
        "valid_objects": len(valid), "cross_object_ratio": ratio,
        "stretched_objects": stretched, "above_lowest_objects": above_lowest,
        "verdict": verdict,
    }
    result["ok"] = bool(result["ok"] and verdict == "pass")


def uv_stats(objects=None, scope="ACTIVE", texture_size=None, max_density_ratio=None):
    obs = _objs(objects, scope)
    rows = [_uv_stats_one(ob) for ob in obs]
    result = {"ok": all(r.get("ok") for r in rows), "objects": rows,
              "note": "judge 口径：有 UV 层 且 零面积 UV 面为 0 才算 ok"}
    if texture_size is not None:
        _add_texel_density(result, obs, texture_size, max_density_ratio)
    elif max_density_ratio is not None:
        raise ValueError("max_density_ratio 需要同时指定 texture_size")
    return _j(result)


def uv_smart_project(objects=None, scope="ACTIVE", angle_limit=66.0, island_margin=0.02,
                     area_weight=0.0, correct_aspect=True, scale_to_bounds=False):
    ang = _num(angle_limit, "angle_limit", 1.0, 89.0)
    mar = _num(island_margin, "island_margin", 0.0, 1.0)
    aw = _num(area_weight, "area_weight", 0.0, 1.0)
    obs = _objs(objects, scope)
    out = []
    for ob in obs:
        rec = {"name": ob.name}
        try:
            r = _with_edit(ob, lambda: str(bpy.ops.uv.smart_project(
                angle_limit=math.radians(ang), island_margin=mar, area_weight=aw,
                correct_aspect=bool(correct_aspect), scale_to_bounds=bool(scale_to_bounds))))
            rec["op"] = r
            rec.update(_uv_stats_one(ob))
        except Exception as e:
            rec["ok"] = False
            rec["error"] = "%s: %s" % (type(e).__name__, str(e)[:180])
        out.append(rec)
    return _j({"ok": all(r.get("ok") for r in out), "objects": out,
               "params": {"angle_limit": ang, "island_margin": mar, "area_weight": aw}})


def uv_unwrap(objects=None, scope="ACTIVE", method=None, margin=0.001, fill_holes=True,
              correct_aspect=True, use_subsurf_data=False):
    allow, default = _enum_items("uv.unwrap", "method")
    m = None
    if method:
        m = str(method).upper()
        if allow and m not in allow:
            return _j({"ok": False, "error": "unwrap method=%s 不在允许值里" % m, "allowed": allow})
    else:
        for cand in ("SLIM", "MINIMUM_STRETCH", "ANGLE_BASED", "CONFORMAL"):
            if (not allow) or cand in allow:
                m = cand
                break
        m = m or (default if isinstance(default, str) else None)
    mar = _num(margin, "margin", 0.0, 1.0)
    obs = _objs(objects, scope)
    out = []
    for ob in obs:
        rec = {"name": ob.name, "method": m}
        try:
            kw = {"margin": mar}
            if m:
                kw["method"] = m
            kw["fill_holes"] = bool(fill_holes)
            kw["correct_aspect"] = bool(correct_aspect)
            try:
                rec["op"] = _with_edit(ob, lambda: str(bpy.ops.uv.unwrap(**kw)))
            except TypeError:
                kw.pop("method", None)
                rec["op"] = _with_edit(ob, lambda: str(bpy.ops.uv.unwrap(**kw)))
                rec["method_note"] = "该 Blender 版本的 unwrap 不接受 method（用默认算法）"
            rec.update(_uv_stats_one(ob))
        except Exception as e:
            rec["ok"] = False
            rec["error"] = "%s: %s" % (type(e).__name__, str(e)[:180])
        out.append(rec)
    return _j({"ok": all(r.get("ok") for r in out), "objects": out, "allowed_methods": allow})


def uv_project(objects=None, scope="ACTIVE", type="CUBE", correct_aspect=True, scale_to_bounds=False,
               cube_size=1.0):
    t = str(type or "CUBE").upper()
    ops_map = {"CUBE": ("uv.cube_project", "cube_size"), "SPHERE": ("uv.sphere_project", None),
               "CYLINDER": ("uv.cylinder_project", None)}
    if t not in ops_map:
        return _j({"ok": False, "error": "未知 type：%s（CUBE/SPHERE/CYLINDER）" % type})
    obs = _objs(objects, scope)
    out = []
    for ob in obs:
        rec = {"name": ob.name, "type": t}
        path, size_kw = ops_map[t]
        fn = bpy.ops
        for k in path.split("."):
            fn = getattr(fn, k)
        try:
            kw = {"correct_aspect": bool(correct_aspect), "scale_to_bounds": bool(scale_to_bounds)}
            if size_kw:
                kw[size_kw] = _num(cube_size, "cube_size", 1e-6, 1e6, 1.0)
            rec["op"] = _with_edit(ob, lambda: str(fn(**kw)))
            rec.update(_uv_stats_one(ob))
        except Exception as e:
            rec["ok"] = False
            rec["error"] = "%s: %s" % (type(e).__name__, str(e)[:180])
        out.append(rec)
    return _j({"ok": all(r.get("ok") for r in out), "objects": out})


def uv_pack(objects=None, scope="ACTIVE", margin=0.001, rotate=True, margin_method=None,
            shape_method=None, scale=True):
    mm, mm_default = _enum_items("uv.pack_islands", "margin_method")
    sm, sm_default = _enum_items("uv.pack_islands", "shape_method")
    mar = _num(margin, "margin", 0.0, 1.0)
    obs = _objs(objects, scope)
    out = []
    for ob in obs:
        rec = {"name": ob.name}
        kw = {"margin": mar, "rotate": bool(rotate), "scale": bool(scale)}
        if margin_method:
            v = str(margin_method).upper()
            if mm and v not in mm:
                return _j({"ok": False, "error": "margin_method=%s 不在允许值里" % v, "allowed": mm})
            kw["margin_method"] = v
        if shape_method:
            v = str(shape_method).upper()
            if sm and v not in sm:
                return _j({"ok": False, "error": "shape_method=%s 不在允许值里" % v, "allowed": sm})
            kw["shape_method"] = v
        try:
            rec["op"] = _with_edit(ob, lambda: str(bpy.ops.uv.pack_islands(**kw)))
            rec.update(_uv_stats_one(ob))
        except Exception as e:
            rec["ok"] = False
            rec["error"] = "%s: %s" % (type(e).__name__, str(e)[:180])
        out.append(rec)
    return _j({"ok": all(r.get("ok") for r in out), "objects": out,
               "allowed": {"margin_method": mm, "shape_method": sm}})


def uv_selftest():
    """自检：临时立方体 → smart project → 断言有 UV 且无零面积 UV 面 → 删净。"""
    import bmesh
    me = bpy.data.meshes.new("__dsh_uv_selftest")
    ob = bpy.data.objects.new("__dsh_uv_selftest", me)
    bpy.context.scene.collection.objects.link(ob)
    ev = {}
    try:
        bm = bmesh.new()
        bmesh.ops.create_cube(bm, size=1.0)
        bm.to_mesh(me)
        bm.free()
        ev["before_has_uv"] = bool(me.uv_layers)
        r = json.loads(uv_smart_project(objects=[ob.name], angle_limit=66.0, island_margin=0.01))
        ev["project"] = {"ok": r.get("ok"), "uv_layers": r["objects"][0].get("uv_layers"),
                         "degenerate": r["objects"][0].get("degenerate_uv_faces"),
                         "uv_bbox": r["objects"][0].get("uv_bbox"), "op": r["objects"][0].get("op")}
        r2 = json.loads(uv_pack(objects=[ob.name], margin=0.01))
        ev["pack"] = {"ok": r2.get("ok"), "uv_bbox": r2["objects"][0].get("uv_bbox")}
        ok = bool(ev["project"]["uv_layers"]) and ev["project"]["degenerate"] == 0 and ev["pack"]["ok"]
        return _j({"ok": ok, "evidence": ev})
    except Exception as e:
        return _j({"ok": False, "evidence": ev, "error": "%s: %s" % (type(e).__name__, str(e)[:200])})
    finally:
        try:
            bpy.data.objects.remove(ob, do_unlink=True)
            bpy.data.meshes.remove(me, do_unlink=True)
        except Exception:
            pass


def uv_help():
    return _j({
        "module": "uv_tools.py", "version": UV_VERSION,
        "ops": {
            "uv_stats": "只读：UV 层名 / UV bbox / 零面积 UV 面 / 出 0-1 的 loop 数（judge：有层且零面积=0）；"
                        "指定 texture_size=[width_px,height_px] 另验纹素密度，max_density_ratio=2；不改默认回执",
            "uv_smart_project": "angle_limit（度，默认 66）/ island_margin / area_weight / correct_aspect / scale_to_bounds",
            "uv_unwrap": "method 自动挑 SLIM→MINIMUM_STRETCH→ANGLE_BASED→CONFORMAL（可用值从 RNA 读，传错报 allowed）",
            "uv_project": "type=CUBE|SPHERE|CYLINDER（+ cube_size）",
            "uv_pack": "margin / rotate / margin_method / shape_method（枚举同样从 RNA 读）",
            "uv_selftest": "自检：立方体 smart project + pack，断言有 UV 且无零面积面",
            "uv_help": "本表",
        },
        "workflow": ["uv_stats 看现状", "uv_smart_project 一把过（机械件/硬表面）",
                     "或 uv_unwrap（有机/角色，SLIM 最省拉伸）", "uv_pack 排布",
                     "uv_stats 复检零面积=0", "deliver_export 出带贴图的 OBJ/MTL"],
        "texel_density": "按原网格当前 world 矩阵与场景 scale_length，以三角形 UV 面积/世界面积 × 贴图像素数求平方根（px/m）；"
                         "mean 为总面积比的开根结果，p10/p90 为按三角形等权的密度分位数，stretch_ratio 为最大/最小。"
                         "缺失/部分无效样本 degraded，单对象或不完整组的 cross_object_ratio 为 null。"
                         "不计算已求值修改器、贴图实际尺寸、重叠岛或方向性各向异性；面积相同的方向扭曲仍可能通过。"
                         "不把高于最低值者视作必然有错。",
        "side_effects": "UV 算子要进 EDIT 模式并全选面；本模块在 finally 里恢复原对象/模式/选择",
    })


def uv_dispatch(op, args_json):
    args = {}
    if isinstance(args_json, str) and args_json.strip():
        try:
            args = json.loads(args_json)
        except Exception as e:
            return _j({"ok": False, "error": "args 不是合法 JSON: %s" % str(e)[:120]})
    if not isinstance(args, dict):
        return _j({"ok": False, "error": "args 需要对象"})
    kw = {}
    for k, v in args.items():
        if k == "args" and isinstance(v, dict):
            kw.update(v)
        else:
            kw[k] = v
    ops = {"stats": uv_stats, "smart_project": uv_smart_project, "unwrap": uv_unwrap,
           "project": uv_project, "pack": uv_pack, "selftest": uv_selftest, "help": uv_help}
    fn = ops.get(str(op))
    if fn is None:
        return _j({"ok": False, "error": "unknown uv op", "op": op, "ops": sorted(ops)})
    import inspect
    try:
        allowed = set(inspect.signature(fn).parameters)
        unknown = sorted(set(kw) - allowed)
        if unknown:
            return _j({"ok": False, "error": "不认识的参数 %s" % unknown, "op": op, "allowed": sorted(allowed)})
    except (TypeError, ValueError):
        pass
    try:
        return fn(**kw)
    except TypeError as e:
        return _j({"ok": False, "error": "参数不匹配: %s" % str(e)[:200], "op": op, "help": uv_help()})
    except Exception as e:
        return _j({"ok": False, "error": "%s: %s" % (type(e).__name__, str(e)[:220]), "op": op})


_DshApi = _KIT.Api

_K = kernel_or_none()
if _K is not None:
    _K.dsh_uv_api = _DshApi({"version": UV_VERSION, "dispatch": uv_dispatch, "stats": uv_stats,
                             "smart_project": uv_smart_project, "unwrap": uv_unwrap,
                             "project": uv_project, "pack": uv_pack, "selftest": uv_selftest,
                             "help": uv_help})
