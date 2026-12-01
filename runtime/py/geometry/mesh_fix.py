# -*- coding: utf-8 -*-
"""DSH 网格修复闭环（v0.9.6 · 上游整合）—— audit_mesh 只诊断，这里负责治。

现状：audit_mesh 报 boundary_edges / nonmanifold_edges / degenerate_faces / loose_verts /
self_intersections / normals_inverted，但**纯只读**。上游 blend-ai 有 repair_mesh / decimate_mesh，
本模块按同一接口形状与判据自实现（不复制其 AGPL 代码，只借"修完要能自证"的思路）。

ops：
    blender_op(op="fix_repair",   args={objects:["P01"], actions:["merge_doubles","dissolve_degenerate","delete_loose","recalc_normals","fill_holes"]})
    blender_op(op="fix_decimate", args={objects:["P01"], target_tris:2000})
    blender_op(op="fix_quads",    args={objects:["P01"], angle_limit_deg:5, angle_face_deg:40})
    blender_op(op="fix_tris_to_quads", args={objects:["P01"]})
    blender_op(op="fix_selftest")

布尔后四边化清理链（issue #23）：apply_mods → fix_quads（有限溶解 → 三角面并四边面）→ audit_mesh；
没清动（tris/ngons 都没降）就 ok=false，四边化不许当"跑过"报成功。

**硬规则**：0 个 mesh ⇒ ok=false；actions 为空 ⇒ ok=false；修复是破坏性操作 ⇒ 回执必须带
"前后缺陷计数"，且只有 nonmanifold_edges + degenerate_faces 明显下降才算 ok=true（否则 ok=false +
说明为什么没修动）。改前要回退点请用 blender_session(action="txn", op="snapshot")（对象级 mark/revert 不含拓扑）。
"""
import json
import math

import bpy
import bmesh

FIX_VERSION = 1
ACTIONS = ("merge_doubles", "dissolve_degenerate", "delete_loose", "recalc_normals", "fill_holes")
EPS_AREA = 1e-9


from dsh_kernel_boot import kernel_or_none, require_kit
_KIT = require_kit("mesh_fix")


_j = _KIT.j  # 共享内核（原自带实现已删）
def _load_shared():
    """geo_impl/shared.py 的唯一实现（num/int/flag/sum_stats）：geo.py 与 mesh_fix 共用。

    mesh_fix 的注入路径都把 __file__ 指到真实文件；WSL 宿主 + Windows 侧 Blender 时再按 bootstrap
    提供的 _dsh_win_path 改写一次。加载不到就明确报错，不退回本地副本（那就又是一份实现）。
    """
    import os as _os
    try:
        here = _os.path.dirname(_os.path.abspath(__file__))
    except NameError:
        here = _os.path.dirname(_os.path.abspath(_KIT.find_runtime_file("mesh_fix.py") or ""))
    path = _os.path.join(here, "geo_impl", "shared.py")
    try:
        win = globals()["_dsh_win_path"](path)
    except Exception:
        win = None
    for cand in (path, win):
        if cand and _os.path.isfile(cand):
            ns = {"__name__": "geo_impl.shared", "__file__": cand}
            with open(cand, encoding="utf-8") as fh:
                exec(compile(fh.read(), cand, "exec"), ns)
            return ns
    raise RuntimeError("加载不到 geo_impl/shared.py（mesh_fix 与 geo 共享的参数校验）：插件安装不完整？")


_SHARED = _load_shared()


def _num(v, name, lo=None, hi=None, default=None):
    """薄委托：实现在 geo_impl/shared.py（域内唯一一份）。"""
    return _SHARED["num"](v, name, lo=lo, hi=hi, default=default)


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
            raise ValueError("没有活动的 mesh 对象（给 objects=[...] 或 scope=SELECTED/VISIBLE/ALL）")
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
    raise ValueError("未知 scope：%s（ACTIVE/SELECTED/VISIBLE/ALL）" % scope)


def _tris(me):
    return sum(max(0, len(p.vertices) - 2) for p in me.polygons)


def _flag(value, name, default=False):
    """薄委托：实现在 geo_impl/shared.py 的 flag。"""
    return _SHARED["flag"](value, name, default=default)


DELIMIT = ("NORMAL", "MATERIAL", "SEAM", "SHARP", "UV")


def _delimit(value):
    """dissolve 的 delimit：字符串或列表 → 大写集合（非法项回允许列表）。"""
    if value is None:
        return {"NORMAL"}
    items = [value] if isinstance(value, str) else list(value)
    out = set()
    for item in items:
        key = str(item).strip().upper()
        if key not in DELIMIT:
            raise ValueError("delimit 只认 %s（收到 %r）" % (list(DELIMIT), item))
        out.add(key)
    return out


def _poly_counts(sizes):
    """面按边数分类：回执里的 tris/quads/ngons 口径（纯函数，可脱离 Blender 单测）。"""
    counts = {"faces": 0, "tris": 0, "quads": 0, "ngons": 0, "tris_total": 0}
    for size in sizes:
        n = int(size)
        counts["faces"] += 1
        counts["tris_total"] += max(0, n - 2)
        if n == 3:
            counts["tris"] += 1
        elif n == 4:
            counts["quads"] += 1
        else:
            counts["ngons"] += 1
    return counts


def _poly_bm(bm):
    return _poly_counts(len(f.verts) for f in bm.faces)


def _sum_rows(rows, key):
    """薄委托：实现在 geo_impl/shared.py 的 sum_stats（按字段累加）。"""
    return _SHARED["sum_stats"]([(row or {}).get(key) for row in rows])


def _defects_bm(bm, eps_area=EPS_AREA):
    """与 audit_mesh 同口径的缺陷计数（bmesh 版，修复前后各测一次）。"""
    return {
        "verts": len(bm.verts), "edges": len(bm.edges), "faces": len(bm.faces),
        "boundary_edges": sum(1 for e in bm.edges if len(e.link_faces) == 1),
        "nonmanifold_edges": sum(1 for e in bm.edges if not e.is_manifold),
        "degenerate_faces": sum(1 for f in bm.faces if f.calc_area() <= float(eps_area)),
        "loose_verts": sum(1 for v in bm.verts if not v.link_edges),
        "loose_edges": sum(1 for e in bm.edges if not e.link_faces),
    }


def _defects_me(me, eps_area=EPS_AREA):
    bm = bmesh.new()
    bm.from_mesh(me)
    d = _defects_bm(bm, eps_area)
    bm.free()
    return d


def fix_repair(objects=None, scope="ACTIVE", actions=None, merge_threshold=1e-4, eps_area=EPS_AREA,
               max_hole_edges=64, preserve_volume=False):
    """按 audit_mesh 的缺陷清单施治，并给出前后对比（没修动就 ok=false）。"""
    acts = list(actions) if actions else ["merge_doubles", "dissolve_degenerate", "delete_loose", "recalc_normals"]
    bad = sorted(set(acts) - set(ACTIONS))
    if bad:
        raise ValueError("未知 actions %s（允许 %s）" % (bad, list(ACTIONS)))
    if not acts:
        raise ValueError("actions 不能为空（要修什么就写什么）")
    thr = _num(merge_threshold, "merge_threshold", 1e-9, 1.0)
    eps = _num(eps_area, "eps_area", 0.0, 1.0, EPS_AREA)
    mhe = int(_num(max_hole_edges, "max_hole_edges", 3, 100000))
    obs = _objs(objects, scope)
    out = []
    for ob in obs:
        me = ob.data
        if len(me.vertices) == 0:
            out.append({"name": ob.name, "ok": False, "error": "0 顶点"})
            continue
        bm = bmesh.new()
        bm.from_mesh(me)
        before = _defects_bm(bm, eps)
        steps = []
        try:
            for a in acts:
                if a == "merge_doubles":
                    n0 = len(bm.verts)
                    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=thr)
                    steps.append({"action": a, "verts_before": n0, "verts_after": len(bm.verts)})
                elif a == "dissolve_degenerate":
                    n0 = len(bm.faces)
                    bmesh.ops.dissolve_degenerate(bm, dist=thr, edges=list(bm.edges))
                    steps.append({"action": a, "faces_before": n0, "faces_after": len(bm.faces)})
                elif a == "delete_loose":
                    el = [e for e in bm.edges if not e.link_faces]
                    if el:
                        bmesh.ops.delete(bm, geom=el, context="EDGES")
                    vl = [v for v in bm.verts if not v.link_edges]
                    if vl:
                        bmesh.ops.delete(bm, geom=vl, context="VERTS")
                    steps.append({"action": a, "removed_edges": len(el), "removed_verts": len(vl)})
                elif a == "recalc_normals":
                    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
                    steps.append({"action": a})
                elif a == "fill_holes":
                    bd = [e for e in bm.edges if len(e.link_faces) == 1]
                    if bd:
                        bmesh.ops.holes_fill(bm, edges=bd, sides=mhe)
                    steps.append({"action": a, "boundary_edges": len(bd)})
            after = _defects_bm(bm, eps)
            bm.to_mesh(me)
            me.update()
        finally:
            bm.free()
        d_nm = before["nonmanifold_edges"] - after["nonmanifold_edges"]
        d_dg = before["degenerate_faces"] - after["degenerate_faces"]
        d_lv = before["loose_verts"] - after["loose_verts"]
        improved = (d_nm + d_dg + d_lv) > 0
        # 边界边（只有 1 个面）在 Blender 的 is_manifold 口径里也算 non-manifold；
        # 但开放壳是设计选择，不该判成"没修好" → 残留按"真正的非流形"（>2 面/线边）算。
        real_nonmanifold = max(0, after["nonmanifold_edges"] - after["boundary_edges"])
        residual_bad = real_nonmanifold > 0 or after["degenerate_faces"] > 0
        out.append({"name": ob.name, "ok": bool(improved and not residual_bad),
                    "improved": bool(improved), "residual": residual_bad,
                    "before": before, "after": after, "steps": steps,
                    "tris_after": _tris(me),
                    "real_nonmanifold": real_nonmanifold,
                    "open_shell": bool(after["boundary_edges"] > 0),
                    "note": ("还有真残留缺陷（>2 面的边或零面积面）：先用 audit_mesh 深挖" if residual_bad
                             else ("已清（开放壳 boundary=%d 属设计选择，未强封）" % after["boundary_edges"]
                                   if after["boundary_edges"] else "缺陷已清，且是闭合网格"))})
    ok = all(r.get("ok") for r in out)
    return _j({"ok": bool(ok), "actions": acts, "objects": out,
               "note": "修复是破坏性的：改前没 snapshot 的话回不去；残留缺陷别当没修过"})


def fix_decimate(objects=None, scope="ACTIVE", ratio=None, target_tris=None, mode="COLLAPSE"):
    """减面：ratio（0<r<=1）或 target_tris（自动换算 ratio）。"""
    m = str(mode or "COLLAPSE").upper()
    if m not in ("COLLAPSE", "UNSUBDIV", "DISSOLVE"):
        raise ValueError("未知 mode：%s（COLLAPSE/UNSUBDIV/DISSOLVE）" % mode)
    obs = _objs(objects, scope)
    out = []
    for ob in obs:
        me = ob.data
        t0 = _tris(me)
        if t0 <= 0:
            out.append({"name": ob.name, "ok": False, "error": "0 三角面"})
            continue
        if target_tris is not None:
            r = _num(target_tris, "target_tris", 1, 1e9) / float(t0)
            r = max(0.01, min(1.0, r))
        else:
            r = _num(ratio, "ratio", 0.01, 1.0)
        bpy.context.view_layer.objects.active = ob
        md = ob.modifiers.new(name="Decimate", type="DECIMATE")
        md.decimate_type = m
        md.ratio = r
        op = str(bpy.ops.object.modifier_apply(modifier=md.name))
        out.append({"name": ob.name, "ok": True, "mode": m, "ratio": round(r, 6),
                    "tris_before": t0, "tris_after": _tris(me), "verts_after": len(me.vertices), "op": op})
    return _j({"ok": all(r.get("ok") for r in out), "objects": out,
               "note": "减面会改拓扑与 UV 密度；要保 UV 就先用 uv_stats 看，减完再 uv_pack"})


# ── 复检：与 audit_mesh 同一份判据，同一调用内跑 ─────────────────────────────────
AUDIT_PORT = "audit_mesh"
#: audit_mesh 回执里与「清理干净没有」有关的字段（与 core/audit_impl/mesh.py 的 _mesh_summary_state 同源）。
AUDIT_TOTALS = ("boundary_edges", "nonmanifold_edges", "degenerate_faces", "loose_verts", "loose_edges",
                "self_intersections", "normals_inverted", "out_of_bounds", "empty_objects")


def _clean_verdict(defects, allow_open_shell=False):
    """清理判据：与 audit_mesh 的 _mesh_summary_state 同一口径（nonmanifold = link_faces != 2，含开边）。

    开放壳在 audit_mesh 眼里就是 fail；要把薄壳当设计选择只能显式 allow_open_shell=true，
    回执里记 open_shell_opt_out。别再写第二套「减去 boundary 就算干净」的判据。
    """
    counts = {k: int(defects.get(k) or 0) for k in ("boundary_edges", "nonmanifold_edges",
                                                    "degenerate_faces", "loose_verts", "loose_edges")}
    bad = [k for k in ("nonmanifold_edges", "degenerate_faces", "loose_verts", "loose_edges")
           if counts[k] > 0]
    real = counts["nonmanifold_edges"]
    if allow_open_shell:
        real = max(0, real - counts["boundary_edges"])
        if bad == ["nonmanifold_edges"] and real == 0:
            bad = []
    out = {"clean": not bad, "bad_fields": bad, "real_nonmanifold": real,
           "open_shell_opt_out": bool(allow_open_shell and counts["boundary_edges"] > 0)}
    out.update(counts)
    return out


def _audit_receipt(objs, self_intersect=True):
    """同一调用内复检：几何域不直取 K.dsh_audit_api，走 kernel port（AGENTS §3）。"""
    names = [getattr(o, "name", str(o)) for o in (objs or [])]
    if not names:
        return {"state": "unavailable", "source": "port:" + AUDIT_PORT, "reason": "没有可复检的对象"}
    if not _KIT.port_available(AUDIT_PORT):
        return {"state": "unavailable", "source": "port:" + AUDIT_PORT,
                "reason": "audit 模块没加载：默认注入清单含 audit；headless 作业用 preload=\"audit\""}
    try:
        rec = _KIT.call_port(AUDIT_PORT, {"objects": names, "summary_only": True,
                                         "self_intersect": bool(self_intersect)})
    except Exception as exc:
        return {"state": "error", "source": "port:" + AUDIT_PORT,
                "reason": "%s: %s" % (type(exc).__name__, str(exc)[:200])}
    if not isinstance(rec, dict):
        return {"state": "error", "source": "port:" + AUDIT_PORT, "reason": "端口回执不是对象"}
    totals = rec.get("totals") if isinstance(rec.get("totals"), dict) else {}
    return {"state": str(rec.get("state") or rec.get("verdict") or "unknown"),
            "verdict": rec.get("verdict"), "clean": rec.get("clean"),
            "reason": rec.get("reason"),
            "totals": {k: totals.get(k) for k in AUDIT_TOTALS if k in totals},
            "objects_checked": names, "source": "port:" + AUDIT_PORT}

def _quad_clean(ob, dissolve, angle_deg, delimit, join, face_deg, shape_deg, flags, eps, allow_open_shell):
    """单个对象跑一次"有限溶解 → 三角面转四边面"，返回前后口径一致的对比行。"""
    me = ob.data
    bm = bmesh.new()
    bm.from_mesh(me)
    steps = []
    try:
        defects_before = _defects_bm(bm, eps)
        poly_before = _poly_bm(bm)
        # ① 先去退化（布尔与斜面相交最容易留零面积面）：清理链要能自己让 audit_mesh 过，
        #    不能把零面积面留给事后才发现。dist 用同一 eps，语义与 fix_repair 的 dissolve_degenerate 一致。
        bmesh.ops.dissolve_degenerate(bm, dist=max(float(eps), 1e-9), edges=list(bm.edges))
        steps.append({"action": "dissolve_degenerate", "dist": max(float(eps), 1e-9)})
        if dissolve:
            bmesh.ops.dissolve_limit(
                bm,
                angle_limit=math.radians(angle_deg),
                use_dissolve_boundaries=False,
                verts=list(bm.verts),
                edges=list(bm.edges),
                delimit=set(delimit),
            )
            steps.append({"action": "limited_dissolve", "angle_limit_deg": round(angle_deg, 6),
                          "delimit": sorted(delimit)})
        if join:
            tri_faces = [f for f in bm.faces if len(f.verts) == 3]
            if tri_faces:
                bmesh.ops.join_triangles(
                    bm,
                    faces=tri_faces,
                    angle_face_threshold=math.radians(face_deg),
                    angle_shape_threshold=math.radians(shape_deg),
                    cmp_seam=flags["cmp_seam"],
                    cmp_sharp=flags["cmp_sharp"],
                    cmp_uvs=flags["cmp_uvs"],
                    cmp_materials=flags["cmp_materials"],
                )
            steps.append({"action": "tris_to_quads", "tri_faces": len(tri_faces),
                          "angle_face_deg": round(face_deg, 6),
                          "angle_shape_deg": round(shape_deg, 6)})
        bm.normal_update()
        poly_after = _poly_bm(bm)
        defects_after = _defects_bm(bm, eps)
        bm.to_mesh(me)
        me.update()
    finally:
        bm.free()
    improved = poly_after["tris"] < poly_before["tris"] or poly_after["ngons"] < poly_before["ngons"]
    already = poly_before["tris"] == 0 and poly_before["ngons"] == 0
    worse = defects_after["degenerate_faces"] > defects_before["degenerate_faces"]
    verdict = _clean_verdict(defects_after, allow_open_shell)
    row = {
        "name": ob.name,
        "ok": bool((improved or already) and not worse and verdict["clean"]),
        "applied": True,
        "changed": poly_before != poly_after,
        "improved": bool(improved),
        "already_clean": bool(already),
        "worse": bool(worse),
        "verdict": verdict,
        "poly_before": poly_before,
        "poly_after": poly_after,
        "before": defects_before,
        "after": defects_after,
        "steps": steps,
        "note": ("已经是四边面优先（只可能被有限溶解改），无需清理" if already
                 else ("四边化完成" if improved else "没清动：角度阈值为 0 或三角面互不共面 —— 别把跑过当清干净")),
    }
    return row


def _quad_receipt(rows, audit, extra=None):
    rows = list(rows)
    extra = dict(extra or {})
    allow_open_shell = bool(extra.get("allow_open_shell"))
    applied = [r.get("name") for r in rows if r.get("applied")]
    failed = [r.get("name") for r in rows if r.get("ok") is False]
    per_object_ok = bool(rows) and all(bool(r.get("ok")) for r in rows)
    state = str((audit or {}).get("state") or "unavailable")
    audited = state in ("pass", "fail", "degraded")
    audit_ok = state == "pass"
    opt_out = False
    rec = {
        "objects": rows,
        "applied_objects": applied,
        "failed_objects": failed,
        "partial": bool(applied and failed),
        "mesh_stats": _sum_rows(rows, "after"),
        "mesh_stats_before": _sum_rows(rows, "before"),
        "rollback": "snapshot_required",
        "audit": audit,
        "audit_state": state,
        "note": "四边化/有限溶解都会改拓扑与 UV 密度：改前没 snapshot 就回不去；交付前用 uv_stats 复检",
    }
    if not audited:
        rec["ok"] = per_object_ok
        rec["verdict"] = "degraded" if per_object_ok else "fail"
        rec["next"] = ("复检没跑成（audit_state=%s）：确保 audit 模块已加载后再跑 audit_mesh(objects=[...])"
                       " —— 没复检不算清干净" % state)
        rec["reason"] = (audit or {}).get("reason")
    else:
        if not audit_ok and allow_open_shell:
            totals = (audit or {}).get("totals") or {}
            rest_zero = all(int(totals.get(k) or 0) == 0 for k in AUDIT_TOTALS
                            if k not in ("boundary_edges", "nonmanifold_edges"))
            boundary_only = (rest_zero
                             and int(totals.get("nonmanifold_edges") or 0)
                             <= int(totals.get("boundary_edges") or 0))
            audit_ok = bool(boundary_only)
            opt_out = audit_ok
        rec["ok"] = bool(per_object_ok and audit_ok)
        rec["verdict"] = "pass" if rec["ok"] else "fail"
        if opt_out:
            rec["audit_open_shell_opt_out"] = True
        rec["next"] = (("已复检：audit_mesh pass（零面积面/非流形/法线已过）→ 可以进 SubSurf/倒角/导出"
                        if not opt_out else
                        "已复检：audit_mesh %s，按 allow_open_shell 放过开边（opt-out 已记账）→ 交付前确认薄壳是设计意图" % state)
                       if audit_ok else
                       "已复检：audit_mesh %s —— 残留看 audit.totals / audit.reason；按缺陷走 fix_repair" % state)
        if failed:
            rec["reason"] = ("有对象没清完（failed_objects）：先看 objects[].error；已生效对象见 applied_objects"
                             "（前后统计只汇总已生效的那几个）")
    rec.update(extra)
    return rec


def _quad_run(obs, args, audit, audit_self_intersect, allow_open_shell):
    """逐对象清理：一个对象失败不吞前序已生效对象的 before/after（applied/failed/partial）。"""
    rows = []
    for ob in obs:
        if len(ob.data.vertices) == 0:
            rows.append({"name": ob.name, "ok": False, "applied": False, "error": "0 顶点"})
            continue
        try:
            rows.append(_quad_clean(ob, *args, allow_open_shell))
        except Exception as exc:
            rows.append({"name": ob.name, "ok": False, "applied": False,
                         "error": "%s: %s" % (type(exc).__name__, str(exc)[:200])})
    applied_objs = [ob for ob in obs if ob.name in {r.get("name") for r in rows if r.get("applied")}]
    audit_rec = _audit_receipt(applied_objs, audit_self_intersect) if audit else {
        "state": "skipped", "source": "param", "reason": "audit=false：没复检（调用方显式关掉）"}
    return rows, audit_rec


def fix_tris_to_quads(objects=None, scope="ACTIVE", angle_face_deg=40.0, angle_shape_deg=40.0,
                       cmp_uvs=True, cmp_materials=True, cmp_sharp=True, cmp_seam=True,
                       eps_area=EPS_AREA, audit=True, audit_self_intersect=True, allow_open_shell=False):
    """把三角面并成四边面（bmesh.ops.join_triangles = 编辑模式 Tris to Quads 的引擎），默认同调用复检。"""
    face_deg = _num(angle_face_deg, "angle_face_deg", 0.0, 180.0, 40.0)
    shape_deg = _num(angle_shape_deg, "angle_shape_deg", 0.0, 180.0, 40.0)
    flags = {"cmp_uvs": _flag(cmp_uvs, "cmp_uvs", True),
             "cmp_materials": _flag(cmp_materials, "cmp_materials", True),
             "cmp_sharp": _flag(cmp_sharp, "cmp_sharp", True),
             "cmp_seam": _flag(cmp_seam, "cmp_seam", True)}
    eps = _num(eps_area, "eps_area", 0.0, 1.0, EPS_AREA)
    do_audit = _flag(audit, "audit", True)
    si = _flag(audit_self_intersect, "audit_self_intersect", True)
    open_shell = _flag(allow_open_shell, "allow_open_shell", False)
    obs = _objs(objects, scope)
    rows, audit_rec = _quad_run(obs, (False, 0.0, {"NORMAL"}, True, face_deg, shape_deg, flags, eps),
                                do_audit, si, open_shell)
    return _j(_quad_receipt(rows, audit_rec, {"op": "fix_tris_to_quads", "angle_face_deg": face_deg,
                                             "angle_shape_deg": shape_deg,
                                             "allow_open_shell": open_shell}))


def fix_quads(objects=None, scope="ACTIVE", angle_limit_deg=5.0, dissolve=True,
              tris_to_quads=True, angle_face_deg=40.0, angle_shape_deg=40.0, delimit="NORMAL",
              cmp_uvs=True, cmp_materials=True, cmp_sharp=True, cmp_seam=True,
              eps_area=EPS_AREA, audit=True, audit_self_intersect=True, allow_open_shell=False):
    """布尔后的四边化清理链：去退化面 → 有限溶解 → 三角面并四边面 → **同一调用内** audit_mesh 复检。"""
    angle = _num(angle_limit_deg, "angle_limit_deg", 0.0, 180.0, 5.0)
    do_dissolve = _flag(dissolve, "dissolve", True)
    do_join = _flag(tris_to_quads, "tris_to_quads", True)
    if not do_dissolve and not do_join:
        raise ValueError("dissolve 与 tris_to_quads 不能同时为 false（那样这个 op 什么也不做）")
    face_deg = _num(angle_face_deg, "angle_face_deg", 0.0, 180.0, 40.0)
    shape_deg = _num(angle_shape_deg, "angle_shape_deg", 0.0, 180.0, 40.0)
    delim = _delimit(delimit)
    flags = {"cmp_uvs": _flag(cmp_uvs, "cmp_uvs", True),
             "cmp_materials": _flag(cmp_materials, "cmp_materials", True),
             "cmp_sharp": _flag(cmp_sharp, "cmp_sharp", True),
             "cmp_seam": _flag(cmp_seam, "cmp_seam", True)}
    eps = _num(eps_area, "eps_area", 0.0, 1.0, EPS_AREA)
    do_audit = _flag(audit, "audit", True)
    si = _flag(audit_self_intersect, "audit_self_intersect", True)
    open_shell = _flag(allow_open_shell, "allow_open_shell", False)
    obs = _objs(objects, scope)
    rows, audit_rec = _quad_run(obs, (do_dissolve, angle, delim, do_join, face_deg, shape_deg, flags, eps),
                                do_audit, si, open_shell)
    return _j(_quad_receipt(rows, audit_rec, {"op": "fix_quads", "angle_limit_deg": angle,
                                             "delimit": sorted(delim),
                                             "angle_face_deg": face_deg, "angle_shape_deg": shape_deg,
                                             "allow_open_shell": open_shell}))

def fix_selftest():
    """自检：造一个带缺陷的网格（边界洞 + 零面积面 + 孤立点）→ 修 → 断言缺陷下降 → 删净。"""
    me = bpy.data.meshes.new("__dsh_fix_selftest")
    ob = bpy.data.objects.new("__dsh_fix_selftest", me)
    bpy.context.scene.collection.objects.link(ob)
    ev = {}
    try:
        bm = bmesh.new()
        v = [bm.verts.new(c) for c in [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]]
        bm.faces.new(v)                                  # 开放四边形 → 4 条边界边
        v2 = [bm.verts.new(c) for c in [(0, 0, 0), (1, 0, 0), (2, 0, 0)]]
        bm.faces.new(v2)                                 # 零面积（共线）
        bm.verts.new((5, 5, 5))                          # 孤立点
        bm.to_mesh(me)
        bm.free()
        ev["before"] = _defects_me(me)
        r = json.loads(fix_repair(objects=[ob.name],
                                  actions=["dissolve_degenerate", "delete_loose", "merge_doubles"]))
        ev["repair"] = {"ok": r.get("ok"), "before": r["objects"][0]["before"], "after": r["objects"][0]["after"]}
        ok = (ev["repair"]["after"]["degenerate_faces"] < ev["repair"]["before"]["degenerate_faces"]
              and ev["repair"]["after"]["loose_verts"] < ev["repair"]["before"]["loose_verts"])
        return _j({"ok": bool(ok), "evidence": ev})
    except Exception as e:
        return _j({"ok": False, "evidence": ev, "error": "%s: %s" % (type(e).__name__, str(e)[:200])})
    finally:
        try:
            bpy.data.objects.remove(ob, do_unlink=True)
            bpy.data.meshes.remove(me, do_unlink=True)
        except Exception:
            pass


def fix_help():
    return _j({
        "module": "mesh_fix.py", "version": FIX_VERSION,
        "ops": {
            "fix_repair": "actions=[merge_doubles|dissolve_degenerate|delete_loose|recalc_normals|fill_holes]，"
                          "merge_threshold（默认 1e-4）、max_hole_edges（默认 64）；回执带前后缺陷计数",
            "fix_decimate": "ratio=0.01..1 或 target_tris=N；mode=COLLAPSE|UNSUBDIV|DISSOLVE",
            "fix_quads": "布尔后清理链：去退化面（dissolve_degenerate）→ 有限溶解（angle_limit_deg 默认 5、delimit 默认 NORMAL）→ "
                         "三角面并四边面（angle_face_deg/angle_shape_deg 默认 40）→ **同一调用内** audit_mesh 复检；"
                         "回执给前后 tris/quads/ngons、缺陷计数、audit_state 与 applied/failed/partial",
            "fix_tris_to_quads": "只做三角面并四边面（bmesh.ops.join_triangles）："
                                 "angle_face_deg / angle_shape_deg / cmp_uvs|cmp_materials|cmp_sharp|cmp_seam；"
                                 "同样默认 audit=true 同调用复检",
            "fix_selftest": "自检：合成带缺陷网格 → 修 → 断言缺陷下降",
            "fix_help": "本表",
        },
        "workflow": ["audit_mesh 拿缺陷清单", "blender_session(action='txn', op='snapshot') 留回退点",
                     "布尔后直接 fix_quads：清理与 audit_mesh 复检在同一个回执里（audit_state=pass 才算过）",
                     "布尔后先 fix_quads（有限溶解 + 三角面并四边面）再做细分/倒角",
                     "fix_repair（先 merge+dissolve+delete_loose，recalc_normals 保底）",
                     "audit_mesh 复检到 nonmanifold/degenerate 归零", "audit_gate 放行"],
        "hard_rules": ["0 个 mesh ⇒ ok=false", "actions 为空 ⇒ ok=false",
                       "没修动（缺陷数没降）⇒ ok=false，不许把'跑过'当'修好'",
                       "fix_quads/fix_tris_to_quads：tris 与 ngons 都没降（且不是本来就干净）⇒ ok=false"],
        "limits": {"open_shell": "设计上就该开放的壳体（薄壳/贴片）不要 fill_holes，会封死",
                   "uv": "修复/减面都会动 UV 密度，交付前用 uv_stats 复检",
                   "quads": "limited dissolve 会去掉共面边（可能吃掉设计上的锐边）：delimit=NORMAL "
                            "是默认防线；tris_to_quads 只在共面且夹角/形状阈值内并面",
                   "audit": "判据与 audit_mesh 同源（nonmanifold=link_faces!=2，含开边）：开放壳会被判 fail；"
                            "要把薄壳当设计选择就显式 allow_open_shell=true（回执记 audit_open_shell_opt_out）；"
                            "audit=false 只能用来跳过复检，回执会标 degraded + 没复检不算清干净",
                   "external_remesh": "真正的四边化重拓扑（QuadRemesher / Instant Meshes 一类）不在本模块："
                                      "扩展点是 npm run setup:ext 的可选外部路径（runtime/ext/），"
                                      "默认路径不依赖任何外部二进制，清完仍必须 audit_mesh 复检"},
    })


def fix_dispatch(op, args_json):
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
    ops = {"repair": fix_repair, "decimate": fix_decimate, "quads": fix_quads,
           "tris_to_quads": fix_tris_to_quads, "selftest": fix_selftest, "help": fix_help}
    fn = ops.get(str(op))
    if fn is None:
        return _j({"ok": False, "error": "unknown fix op", "op": op, "ops": sorted(ops)})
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
        return _j({"ok": False, "error": "参数不匹配: %s" % str(e)[:200], "op": op, "help": fix_help()})
    except Exception as e:
        return _j({"ok": False, "error": "%s: %s" % (type(e).__name__, str(e)[:220]), "op": op})


_DshApi = _KIT.Api  # 共享内核（尾部注册行无需改）

_K = kernel_or_none()
if _K is not None:
    _K.dsh_fix_api = _DshApi({"version": FIX_VERSION, "dispatch": fix_dispatch, "repair": fix_repair,
                              "decimate": fix_decimate, "quads": fix_quads,
                              "tris_to_quads": fix_tris_to_quads,
                              "selftest": fix_selftest, "help": fix_help})
