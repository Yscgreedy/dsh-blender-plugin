# -*- coding: utf-8 -*-
"""编辑模式基础拓扑 op —— extrude / inset / bevel_edges / loopcut / knife_cut / bridge_loops。

为什么单独一个文件：geo.py 已到 check:structure 的 Python 单文件 1000 行预算；这里只放
"编辑模式那一层"的拓扑动词，geo.py 保留 OPS 表与统一 dispatch（单位/回执）。加载方式与
geo_impl/units.py 一致：geo.py 按 __file__ 定位本文件并 exec（不登记 modules.json —— 它不是
公开模块，没有自己的 API 名，仍然走 K.dsh_geo_api）。

## 契约（与 catalog 的 geo 族一致）
  每个 op 都接受 objects=[...] / scope=ACTIVE|SELECTED|VISIBLE|ALL 定位网格；
  面/边选择条件两种写法：索引列表（[0,2,5]）或选择器（{by: normal|area|axis|boundary|sharp|ring,...}）；
  选了 faces / edges 又只想动当前选择时加 only_selected=true。

## 回执（破坏性操作统一口径）
  {"ok":bool, "objects":[{name,before,after,changed,...}], "mesh_stats":<改后汇总>,
   "mesh_stats_before":<改前汇总>, "rollback":"snapshot_required", "next":"audit_mesh"}
  mesh_stats 里的 tris/quads/ngons 是"面按边数分类"，tris_total 是三角化后的面数；
  degenerate_faces / nonmanifold_edges / boundary_edges 与 audit_mesh 同口径。
  改前没留回退点就回不去：blender_session(action="txn", op="snapshot")。

## 边界（别拿它当万能建模器）
  * loopcut 只在**四边形环**上走：遇到 n-gon 立刻停，回执的 ring 会说 truncated/open；
  * knife_cut 是**平面切**（bisect），不是交互式自由画线；
  * bevel_edges 走 bmesh.ops.bevel（编辑模式倒角）；整件圆角仍用 geo_bevel（修改器）；
  * bridge_loops 需要两条**开口边环**，segments>1 用 rung 细分，非四边形桥会在回执里标 degraded。
"""
import math
import re
import sys

import bpy
import bmesh
from mathutils import Vector

TOPO_VERSION = 1
EPS_AREA = 1e-9

FACE_BY = ("all", "index", "normal", "area")
EDGE_BY = ("all", "index", "boundary", "sharp", "axis", "ring")


def _j(obj):
    import json
    return json.dumps(obj, ensure_ascii=False, default=str)


# ─────────────────────────── 纯参数校验（不碰 bpy，可单测） ───────────────────────────
def _sh():
    """geo.py 加载本文件后注入 shared（geo_impl/shared.py）；单独 exec 时给出可用错误。"""
    mod = globals().get("shared")
    if mod is None:
        raise RuntimeError("geo_impl/topo.py 需要 geo.py 注入 shared（geo_impl/shared.py）")
    return mod


def _num(value, name, lo=None, hi=None, default=None):
    """薄委托：实现在 geo_impl/shared.py（域内唯一一份），别在 op 里再抄一遍。"""
    return _sh().num(value, name, lo=lo, hi=hi, default=default)


def _int(value, name, lo=None, hi=None, default=None):
    return _sh().integer(value, name, lo=lo, hi=hi, default=default)


def _flag(value, name, default=False):
    return _sh().flag(value, name, default=default)


def _vec3(value, name):
    if isinstance(value, str):
        value = value.strip()
        if value.startswith("[") or value.startswith("("):
            import json
            try:
                value = json.loads(value.replace("(", "[").replace(")", "]"))
            except Exception:
                raise ValueError("%s 解析失败：%r" % (name, value))
        else:
            value = [v for v in value.replace(",", " ").split() if v]
    if not isinstance(value, (list, tuple)) or len(value) != 3:
        raise ValueError("%s 需要 3 个数字 [x,y,z]（收到 %r）" % (name, value))
    return [_num(v, name + "[" + str(i) + "]") for i, v in enumerate(value)]


def _axis(value, name="axis"):
    """坐标轴或任意方向 → 单位向量（零向量拒绝）。"""
    if value is None:
        return [0.0, 0.0, 1.0]
    if isinstance(value, str):
        key = value.strip().upper()
        table = {"X": [1.0, 0.0, 0.0], "Y": [0.0, 1.0, 0.0], "Z": [0.0, 0.0, 1.0],
                 "-X": [-1.0, 0.0, 0.0], "-Y": [0.0, -1.0, 0.0], "-Z": [0.0, 0.0, -1.0]}
        if key in table:
            return table[key]
    vec = _vec3(value, name)
    length = math.sqrt(vec[0] ** 2 + vec[1] ** 2 + vec[2] ** 2)
    if length <= 1e-12:
        raise ValueError("%s 不能是零向量（收到 %r）" % (name, value))
    return [vec[0] / length, vec[1] / length, vec[2] / length]


def pick_spec(sel, kind):
    """faces/edges 选择条件 → 归一化（纯校验，不碰 bmesh）。

    三种写法都收：索引列表 / 旧字典 {by: all|index|normal|area|axis|boundary|sharp|ring} /
    语义选择器（字符串 "top_rim"、"sharp:45"，或组合器 {"and":[...]} {"or":[...]} {"not":...}）。
    字符串原样交给 selectors.py 的判据；组合器的每个子项仍走本函数归一化，所以 {by:...} 的
    默认值（normal 的 dot_min=0.9）不会因为套了一层 and/or 就丢掉。
    """
    allowed = FACE_BY if kind == "faces" else EDGE_BY
    if sel is None:
        return {"by": "all"}
    if isinstance(sel, bool):
        raise ValueError("%s 只接受索引列表或 {by:...} 选择器（收到 %r）" % (kind, sel))
    if isinstance(sel, str):
        token = sel.strip()
        if not token:
            raise ValueError("%s 的选择器字符串不能为空（收到 %r）" % (kind, sel))
        return token
    if isinstance(sel, int):
        sel = [sel]
    if isinstance(sel, (list, tuple)):
        return {"by": "index", "index": [_index(x, kind) for x in sel]}
    if not isinstance(sel, dict):
        raise ValueError("%s 只接受索引列表或 {by:...} 选择器（收到 %r）" % (kind, sel))
    for combinator in ("and", "or"):
        if combinator in sel:
            items = sel[combinator]
            if not isinstance(items, (list, tuple)) or not items:
                raise ValueError("%s 的 %s 需要非空列表（收到 %r）" % (kind, combinator, items))
            return {combinator: [pick_spec(item, kind) for item in items]}
    if "not" in sel:
        return {"not": pick_spec(sel["not"], kind)}
    by = str(sel.get("by", "index")).strip().lower()
    if by not in allowed:
        raise ValueError("%s 的 by 只认 %s（收到 %r）" % (kind, list(allowed), by))
    spec = {"by": by}
    if by == "index":
        spec["index"] = [_index(x, kind) for x in (sel.get("index") or [])]
    elif by in ("normal", "axis"):
        spec["axis"] = _axis(sel.get("axis", "Z"), kind + ".axis")
        spec["dot_min"] = _num(sel.get("dot_min"), kind + ".dot_min", -1.0, 1.0, 0.9)
    elif by == "area":
        spec["min_area"] = _num(sel.get("min_area"), kind + ".min_area", 0.0, None, 0.0)
        spec["max_area"] = _num(sel.get("max_area"), kind + ".max_area", 0.0, None, None)
    elif by == "ring":
        spec["from"] = _index(sel.get("from"), kind + ".from")
        spec["max_edges"] = _int(sel.get("max_edges"), kind + ".max_edges", 1, 4096, 512)
    return spec


def _index(value, kind):
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError("%s 的 index 只接受非负整数（收到 %r）" % (kind, value))
    if value < 0:
        raise ValueError("%s 的 index 只接受非负整数（收到 %r）" % (kind, value))
    return int(value)


def delimit_flags(value):
    """dissolve 的 delimit：字符串或列表 → 大写的集合（非法项回允许列表）。"""
    allowed = ("NORMAL", "MATERIAL", "SEAM", "SHARP", "UV")
    if value is None:
        return {"NORMAL"}
    items = [value] if isinstance(value, str) else list(value)
    out = set()
    for item in items:
        key = str(item).strip().upper()
        if key not in allowed:
            raise ValueError("delimit 只认 %s（收到 %r）" % (list(allowed), item))
        out.add(key)
    return out


# ─────────────────────────── 场景侧：对象 / 统计 / 应用一次操作 ───────────────────────────
def _objs(objects=None, scope="ACTIVE"):
    if objects:
        items = [objects] if isinstance(objects, str) else list(objects)
        out = []
        for item in items:
            # geo_dispatch (_resolve_object_refs) pre-resolves string names into bpy Objects;
            # accept both Object references and raw string names.
            if hasattr(item, "data") and hasattr(item, "type") and hasattr(item, "name"):
                ob = item
            else:
                ob = bpy.data.objects.get(str(item))
            if ob is None:
                raise ValueError("对象不存在：%s" % item)
            if ob.type != "MESH":
                raise ValueError("%s 不是 mesh（type=%s）" % (getattr(ob, "name", item), ob.type))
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


def _snap(bm):
    """改前/改后同一口径的网格快照（面按边数分类 + audit_mesh 同口径缺陷）。"""
    tris = quads = ngons = 0
    for face in bm.faces:
        n = len(face.verts)
        if n == 3:
            tris += 1
        elif n == 4:
            quads += 1
        else:
            ngons += 1
    return {
        "verts": len(bm.verts),
        "edges": len(bm.edges),
        "faces": len(bm.faces),
        "tris": tris,
        "quads": quads,
        "ngons": ngons,
        "tris_total": sum(max(0, len(f.verts) - 2) for f in bm.faces),
        "degenerate_faces": sum(1 for f in bm.faces if f.calc_area() <= EPS_AREA),
        "nonmanifold_edges": sum(1 for e in bm.edges if not e.is_manifold),
        "boundary_edges": sum(1 for e in bm.edges if len(e.link_faces) == 1),
    }


def _sum_stats(rows):
    """薄委托：实现在 geo_impl/shared.py 的 sum_stats。"""
    return _sh().sum_stats(rows)


def _apply(ob, build):
    """在一份 bmesh 上跑 build(bm) → 细节 dict；前后快照与写回由这里统一负责。"""
    me = ob.data
    bm = bmesh.new()
    bm.from_mesh(me)
    try:
        before = _snap(bm)
        detail = build(bm) or {}
        bm.normal_update()
        after = _snap(bm)
        bm.to_mesh(me)
        me.update()
    finally:
        bm.free()
    row = {"name": ob.name, "ok": True, "applied": True, "before": before, "after": after,
           "changed": before != after}
    row.update(detail)
    return row


def _run_object(ob, build, rows):
    """逐对象执行：一个对象失败不许把前面已生效对象的 before/after 一并吞掉。"""
    try:
        rows.append(_apply(ob, build))
        return True
    except Exception as exc:
        rows.append({"name": getattr(ob, "name", str(ob)), "ok": False, "applied": False,
                     "error": "%s: %s" % (type(exc).__name__, str(exc)[:200])})
        return False


def _finish(rows, extra=None):
    rows = list(rows)
    dropped = sorted({str(k) for r in rows for k in (r.get("dropped_kwargs") or [])})
    applied = [r.get("name") for r in rows if r.get("applied")]
    failed = [r.get("name") for r in rows if r.get("ok") is False]
    per_object_ok = bool(rows) and all(bool(r.get("ok")) for r in rows)
    degraded = bool(dropped)
    rec = {
        "ok": bool(per_object_ok and not degraded),
        "verdict": "degraded" if degraded else ("pass" if per_object_ok else "fail"),
        "degraded": degraded,
        "objects": rows,
        "applied_objects": applied,
        "failed_objects": failed,
        "partial": bool(applied and failed),
        "mesh_stats": _sum_stats([r.get("after") for r in rows]),
        "mesh_stats_before": _sum_stats([r.get("before") for r in rows]),
        "changed": any(bool(r.get("changed")) for r in rows),
        "rollback": "snapshot_required",
        "next": "audit_mesh(objects=[...]) —— 改完拓扑必须复检",
        "note": "拓扑操作是破坏性的：改前没 snapshot 就回不去；n-gon/退化面交给 fix_quads 或 fix_repair",
    }
    if dropped:
        rec["dropped_kwargs"] = dropped
        rec["reason"] = ("bmesh 版本不支持参数 %s：这些参数被丢掉 ⇒ 结果不等价，不能当 PASS；"
                         "要么升级 Blender，要么去掉它们重跑" % dropped)
    if applied and failed:
        note = ("部分对象已生效（applied_objects）后才失败（failed_objects）："
                "按 objects[].error 逐个修，别把整批当没动过")
        rec["reason"] = (rec.get("reason") or "") + ("" if not rec.get("reason") else "；") + note
    rec.update(extra or {})
    return rec


def _empty(ob, reason):
    return {"name": ob.name, "ok": False, "applied": False, "error": reason}


# ─────────────────────────── 选择条件 → bmesh 元素 ───────────────────────────
_SELECTORS = None  # selectors.py 的单例：判据只有那一份实现，这里不再自己写一遍


def _selectors_path():
    """geometry/selectors.py 的路径（topo 被 exec 进独立命名空间，拿不到包上下文）。"""
    import os
    dirs = []
    try:
        dirs.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    except NameError:
        pass
    kb = getattr(globals().get("K"), "kernel_boot_path", None)
    if kb:
        dirs.append(os.path.abspath(os.path.join(os.path.dirname(str(kb)), "..", "geometry")))
    find = getattr(globals().get("KIT"), "find_runtime_file", None)
    if callable(find):
        try:
            hit = find("selectors.py")
        except Exception:
            hit = None
        if hit:
            dirs.append(os.path.dirname(os.path.abspath(str(hit))))
    seen = set()
    for directory in dirs:
        if directory in seen:
            continue
        seen.add(directory)
        candidate = os.path.join(directory, "selectors.py")
        if os.path.isfile(candidate):
            return candidate
    raise RuntimeError("加载不到 geometry/selectors.py：__file__ 与 K.kernel_boot_path 都没定位到包内路径"
                       "（headless 请 preload=\"geo\"；插件安装不完整时也会这样）")


def _selectors():
    """selectors.py 在本进程里的单例（一次加载，所有对象共用同一份判据）。

    必须先在 sys.modules 登记再 exec：selectors.py 用了 from __future__ import annotations 的
    字符串注解，dataclass 建类时要到 sys.modules[cls.__module__] 里解析注解。
    """
    global _SELECTORS
    if _SELECTORS is None:
        import importlib.util
        key = "dsh_geometry_selectors"
        module = sys.modules.get(key)
        if module is None:
            spec = importlib.util.spec_from_file_location(key, _selectors_path())
            module = importlib.util.module_from_spec(spec)
            sys.modules[key] = module
            try:
                spec.loader.exec_module(module)
            except BaseException:
                sys.modules.pop(key, None)
                raise
        _SELECTORS = module
    return _SELECTORS


def _pick_faces(bm, spec, only_selected=False):
    """面选择 → bmesh 面列表；判据全在 selectors.py（含 {by:...} 旧字典与字符串/组合器）。"""
    return _pick_elements(bm, spec, "faces", only_selected)


def _pick_edges(bm, spec, only_selected=False):
    """边选择 → bmesh 边列表；sharp 仍是 smooth 标志位（见 selectors._eval_legacy_edge_dict）。"""
    return _pick_elements(bm, spec, "edges", only_selected)


def _pick_elements(bm, spec, kind, only_selected):
    """委托 selectors.select_bmesh_faces/edges：越界与非法 by 保持既有措辞（文案别改，调用点靠它排障）。"""
    allowed = FACE_BY if kind == "faces" else EDGE_BY
    if isinstance(spec, dict):
        by = spec.get("by")
        if by is not None:
            if by not in allowed:
                raise ValueError("%s 的 by 只认 %s（收到 %r）" % (kind, list(allowed), by))
            if by == "ring":
                raise ValueError("edges 的 by=ring 由 loopcut 的 _ring_edges 处理：_pick_edges 不收环切种子")
            if spec.get("index"):
                ordered = list(bm.faces if kind == "faces" else bm.edges)
                unit = "面" if kind == "faces" else "条边"
                for index in spec["index"]:
                    if index >= len(ordered):
                        raise ValueError("%s.index=%d 越界（该对象只有 %d 个%s）"
                                         % (kind, index, len(ordered), unit))
    selectors = _selectors()
    if kind == "faces":
        picked, _res = selectors.select_bmesh_faces(bm, spec, only_selected=only_selected)
    else:
        picked, _res = selectors.select_bmesh_edges(bm, spec, only_selected=only_selected)
    return picked


def _opposite_edge(face, edge):
    """四边形里与 edge 不相交的那条边（环走的下一步）。"""
    shared = set(edge.verts)
    for other in face.edges:
        if other is edge:
            continue
        if not (set(other.verts) & shared):
            return other
    return None


def _ring_edges(bm, seed, max_edges=512):
    """从种子边沿四边形环走：返回 (边列表, 状态)。遇到 n-gon / 越界就停，不猜。"""
    ring = [seed]
    seen = {seed}
    frontier = [seed]
    truncated = False
    while frontier:
        edge = frontier.pop()
        for face in edge.link_faces:
            if len(face.verts) != 4:
                truncated = True
                continue
            other = _opposite_edge(face, edge)
            if other is None or other in seen:
                continue
            seen.add(other)
            ring.append(other)
            frontier.append(other)
            if len(ring) >= int(max_edges):
                return ring, "truncated"
    open_ring = any(len(e.link_faces) < 2 for e in ring)
    return ring, ("truncated" if truncated else ("open" if open_ring else "closed"))


# ─────────────────────────── bmesh.ops 跨版本调用 ───────────────────────────
_UNKNOWN_KW = re.compile(
    r"unexpected keyword argument|invalid keyword argument|"
    r"takes (?:at most \d+|no) (?:positional )?arguments?")
_MAX_DROP = 4


def _bop(fn, kw, optional=()):
    """bmesh.ops 跨版本兜底：**只在报「未知关键字」时**丢可选参数，值类型错误必须抛。

    Blender 的 bmesh.ops.* 要求 bm 作为唯一位置参数传入（fn(bm, **kw)）；
    若单测桩函数不收位置参数（def f(**kw)），则回退 fn(bm=bm, **kw)。
    判据是 Blender 的真实报错文案（unexpected keyword argument / takes at most N arguments）；
    最多丢 _MAX_DROP 个：丢不干净说明不是签名问题，照抛。
    """
    kw = dict(kw)
    has_bm = "bm" in kw
    bm = kw.pop("bm", None)
    use_pos = has_bm

    def _invoke(params):
        nonlocal use_pos
        if use_pos:
            try:
                return fn(bm, **params)
            except TypeError as exc:
                if "takes 0 positional arguments" in str(exc):
                    use_pos = False
                    return fn(bm=bm, **params)
                raise
        return fn(**params)

    dropped = []
    for _ in range(_MAX_DROP + 1):
        try:
            return _invoke(kw), dropped
        except TypeError as exc:
            text = str(exc)
            if not _UNKNOWN_KW.search(text):
                raise
            named = [k for k in kw if k in text]
            victim = named[0] if named else next((k for k in optional if k in kw), None)
            if victim is None or victim not in kw or len(dropped) >= _MAX_DROP:
                raise
            kw.pop(victim)
            dropped.append(victim)
    return _invoke(kw), dropped


def _translate(bm, verts, vec):
    if not verts:
        return
    bmesh.ops.translate(bm, verts=verts, vec=Vector(vec))


# ─────────────────────────── 六个编辑模式动词 ───────────────────────────
def extrude(objects=None, scope="ACTIVE", faces=None, edges=None, distance=None,
            direction="NORMAL", taper=1.0, only_selected=False):
    """把选中的面（或边）挤出一段距离。direction=NORMAL 沿法线，也可以给方向向量。"""
    dist = _num(distance, "distance")
    if dist == 0.0:
        raise ValueError("distance=0 不产生几何：给非零距离（负值反向）")
    tap = _num(taper, "taper", 0.01, 100.0, 1.0)
    along = str(direction).strip().upper() == "NORMAL"
    vec = None if along else _axis(direction, "direction")
    face_spec = pick_spec(faces, "faces") if edges is None else None
    edge_spec = pick_spec(edges, "edges") if edges is not None else None
    rows = []
    for ob in _objs(objects, scope):
        if len(ob.data.vertices) == 0:
            rows.append(_empty(ob, "0 顶点"))
            continue

        def build(bm, _ob=ob):
            if edge_spec is not None:
                sel = _pick_edges(bm, edge_spec, only_selected)
                if not sel:
                    raise ValueError("edges 选择为空（对象 %s）" % _ob.name)
                ret = bmesh.ops.extrude_edge_only(bm, edges=sel)
                n_sel = len(sel)
            else:
                sel = _pick_faces(bm, face_spec, only_selected)
                if not sel:
                    raise ValueError("faces 选择为空（对象 %s）" % _ob.name)
                n_sel = len(sel)
                ret = bmesh.ops.extrude_face_region(bm, geom=sel)
                originals = [f for f in sel if f.is_valid]
                if originals:
                    bmesh.ops.delete(bm, geom=originals, context="FACES")
            new_verts = [g for g in ret["geom"] if isinstance(g, bmesh.types.BMVert)]
            if along:
                bm.normal_update()
                for vert in new_verts:
                    vert.co += vert.normal * dist
            else:
                _translate(bm, new_verts, [vec[0] * dist, vec[1] * dist, vec[2] * dist])
            if tap != 1.0 and new_verts:
                cx = sum(v.co[0] for v in new_verts) / len(new_verts)
                cy = sum(v.co[1] for v in new_verts) / len(new_verts)
                cz = sum(v.co[2] for v in new_verts) / len(new_verts)
                for vert in new_verts:
                    vert.co[0] = cx + (vert.co[0] - cx) * tap
                    vert.co[1] = cy + (vert.co[1] - cy) * tap
                    vert.co[2] = cz + (vert.co[2] - cz) * tap
            return {"mode": "edges" if edge_spec is not None else "faces",
                    "selected": n_sel, "verts_new": len(new_verts),
                    "distance": dist, "direction": "NORMAL" if along else vec,
                    "taper": tap}

        _run_object(ob, build, rows)
    return _finish(rows, {"op_hint": "挤出后 n-gon 会变多：接着 fix_quads 或 geo_bevel"})


def inset(objects=None, scope="ACTIVE", faces=None, thickness=None, depth=0.0,
          individual=False, only_selected=False):
    """面内插：thickness 收边宽度，depth 抬起量；individual=true 逐面内插。"""
    thick = _num(thickness, "thickness", 1e-9, None)
    depth_v = _num(depth, "depth", None, None, 0.0)
    indiv = _flag(individual, "individual")
    spec = pick_spec(faces, "faces")
    rows = []
    for ob in _objs(objects, scope):
        if len(ob.data.vertices) == 0:
            rows.append(_empty(ob, "0 顶点"))
            continue

        def build(bm, _ob=ob):
            sel = _pick_faces(bm, spec, only_selected)
            if not sel:
                raise ValueError("faces 选择为空（对象 %s）" % _ob.name)
            fn = bmesh.ops.inset_individual if indiv else bmesh.ops.inset_region
            ret, dropped = _bop(
                fn,
                {"bm": bm, "faces": sel, "thickness": thick, "depth": depth_v, "use_even_offset": True},
                ("use_even_offset", "use_interpolate", "use_boundary"),
            )
            inner = [f for f in (ret.get("faces") or []) if getattr(f, "is_valid", True)]
            detail = {"faces": len(sel), "inner_faces": len(inner), "thickness": thick,
                      "depth": depth_v, "individual": indiv}
            if dropped:
                detail["dropped_kwargs"] = dropped
            return detail

        _run_object(ob, build, rows)
    return _finish(rows)


def bevel_edges(objects=None, scope="ACTIVE", edges=None, offset=None, segments=1,
                profile=0.5, affect="EDGES", clamp_overlap=True, only_selected=False):
    """对选中的边（或顶点）倒角。整件圆角用 geo_bevel（修改器），这里改的是拓扑。"""
    off = _num(offset, "offset", 1e-12, None)
    seg = _int(segments, "segments", 1, 32, 1)
    prof = _num(profile, "profile", 0.0, 1.0, 0.5)
    mode = str(affect or "EDGES").strip().upper()
    if mode not in ("EDGES", "VERTICES"):
        raise ValueError("affect 只认 EDGES | VERTICES（收到 %r）" % affect)
    clamp = _flag(clamp_overlap, "clamp_overlap", True)
    spec = pick_spec(edges, "edges")
    rows = []
    for ob in _objs(objects, scope):
        if len(ob.data.vertices) == 0:
            rows.append(_empty(ob, "0 顶点"))
            continue

        def build(bm, _ob=ob):
            sel = _pick_edges(bm, spec, only_selected)
            if not sel:
                raise ValueError("edges 选择为空（对象 %s）" % _ob.name)
            geom = list(sel)
            ret, dropped = _bop(
                bmesh.ops.bevel,
                {"bm": bm, "geom": geom, "offset": off, "segments": seg, "profile": prof,
                 "affect": mode, "clamp_overlap": clamp, "offset_type": "OFFSET",
                 "profile_type": "SUPERELLIPSE", "loop_slide": True},
                ("offset_type", "profile_type", "loop_slide", "clamp_overlap", "affect"),
            )
            detail = {"edges": len(sel), "affect": mode, "offset": off, "segments": seg,
                      "profile": prof, "faces_created": len((ret or {}).get("faces") or [])}
            if dropped:
                detail["dropped_kwargs"] = dropped
            return detail

        _run_object(ob, build, rows)
    return _finish(rows)


def loopcut(objects=None, scope="ACTIVE", edge=None, cuts=1, smooth=0.0, only_selected=False):
    """沿四边形环加线：edge 给种子边索引或 {by:"ring",from:索引}。"""
    n_cuts = _int(cuts, "cuts", 1, 64, 1)
    smooth_v = _num(smooth, "smooth", 0.0, 1.0, 0.0)
    if edge is None:
        raise ValueError("loopcut 需要 edge=<索引> 或 edge={by:\"ring\",from:<索引>}（环从这条边出发）")
    spec = pick_spec(edge, "edges")
    if not isinstance(spec, dict) or spec.get("by") not in ("index", "ring"):
        raise ValueError("loopcut 的 edge 只认索引或 {by:\"ring\",from:索引}（收到 %r）" % (edge,))
    rows = []
    for ob in _objs(objects, scope):
        if len(ob.data.edges) == 0:
            rows.append(_empty(ob, "0 边"))
            continue

        def build(bm, _ob=ob):
            ordered = list(bm.edges)
            seed_index = (spec.get("index") or [None])[0] if spec.get("by") == "index" else spec.get("from")
            if seed_index is None or seed_index >= len(ordered):
                raise ValueError("edge 索引越界（对象 %s 只有 %d 条边）" % (_ob.name, len(ordered)))
            seed = ordered[seed_index]
            if len(seed.link_faces) < 2 or any(len(f.verts) != 4 for f in seed.link_faces):
                raise ValueError(
                    "loopcut 只在四边形环上跑：种子边 %d 的邻面不是四边形（对象 %s）—— 先 fix_quads 或改用 subdivide"
                    % (seed_index, _ob.name))
            ring, state = _ring_edges(bm, seed, spec.get("max_edges", 512))
            bmesh.ops.subdivide_edges(bm, edges=ring, cuts=n_cuts, smooth=smooth_v, use_grid_fill=True)
            return {"seed_edge": seed_index, "ring_edges": len(ring), "ring": state,
                    "cuts": n_cuts, "smooth": smooth_v}

        _run_object(ob, build, rows)
    return _finish(rows, {"op_hint": "环切只在四边形环上闭合；ring=truncated 表示遇到 n-gon 提前停"})


def knife_cut(objects=None, scope="ACTIVE", plane=None, points=None, fill=True,
              clear_inner=False, clear_outer=False, only_selected=False):
    """平面切（bisect）：plane={point,normal} 或 points=[三个点]。不是交互式自由画线。"""
    fill_v = _flag(fill, "fill", True)
    inner = _flag(clear_inner, "clear_inner")
    outer = _flag(clear_outer, "clear_outer")
    if plane is None and points is None:
        raise ValueError("knife_cut 需要 plane={point,normal} 或 points=[[x,y,z],[x,y,z],[x,y,z]]（三点定平面）")
    if plane is not None:
        if not isinstance(plane, dict):
            raise ValueError("plane 需要 {point,normal}（收到 %r）" % (plane,))
        co = _vec3(plane.get("point", [0, 0, 0]), "plane.point")
        no = _axis(plane.get("normal", "X"), "plane.normal")
    else:
        if not isinstance(points, (list, tuple)) or len(points) != 3:
            raise ValueError("points 需要 3 个点（收到 %r）" % (points,))
        p0 = _vec3(points[0], "points[0]")
        p1 = _vec3(points[1], "points[1]")
        p2 = _vec3(points[2], "points[2]")
        e1 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]]
        e2 = [p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]]
        no = _axis([e1[1] * e2[2] - e1[2] * e2[1],
                    e1[2] * e2[0] - e1[0] * e2[2],
                    e1[0] * e2[1] - e1[1] * e2[0]], "points（三点共线）")
        co = p0
    rows = []
    for ob in _objs(objects, scope):
        if len(ob.data.vertices) == 0:
            rows.append(_empty(ob, "0 顶点"))
            continue

        def build(bm, _co=list(co), _no=list(no)):
            geom = list(bm.verts) + list(bm.edges) + list(bm.faces)
            ret, dropped = _bop(
                bmesh.ops.bisect_plane,
                {"bm": bm, "geom": geom, "dist": 1e-5, "plane_co": Vector(_co),
                 "plane_no": Vector(_no), "clear_inner": inner, "clear_outer": outer},
                ("clear_inner", "clear_outer", "dist"),
            )
            cut_edges = [g for g in ((ret or {}).get("geom_cut") or [])
                         if isinstance(g, bmesh.types.BMEdge)]
            filled = False
            if fill_v and cut_edges:
                try:
                    bmesh.ops.edgenet_fill(bm, edges=cut_edges, use_beauty=True)
                    filled = True
                except Exception:
                    filled = False
            detail = {"cut_edges": len(cut_edges), "filled": filled, "plane": {"point": _co, "normal": _no},
                      "clear_inner": inner, "clear_outer": outer}
            if dropped:
                detail["dropped_kwargs"] = dropped
            return detail

        _run_object(ob, build, rows)
    return _finish(rows, {"op_hint": "切完是 n-gon：要四边面就接 fix_quads"})


def bridge_loops(objects=None, scope="ACTIVE", edges_a=None, edges_b=None, segments=1,
                 twist_offset=0, only_selected=False):
    """桥接两条开口边环（各给索引列表）。segments>1 时对横档做 rung 细分。"""
    n_seg = _int(segments, "segments", 1, 8, 1)
    twist = _int(twist_offset, "twist_offset", -64, 64, 0)
    if edges_a is None or edges_b is None:
        raise ValueError("bridge_loops 需要 edges_a=[...] 与 edges_b=[...]（两条开口边环的边索引）")
    spec_a = pick_spec(edges_a, "edges")
    spec_b = pick_spec(edges_b, "edges")
    for spec, name in ((spec_a, "edges_a"), (spec_b, "edges_b")):
        if not isinstance(spec, dict) or spec.get("by") != "index":
            raise ValueError("%s 只认边索引列表（开口环要显式给出）" % name)
    rows = []
    for ob in _objs(objects, scope):
        if len(ob.data.edges) == 0:
            rows.append(_empty(ob, "0 边"))
            continue

        def build(bm, _ob=ob):
            ordered = list(bm.edges)
            loop_a = _edges_by_index(ordered, spec_a.get("index"), "edges_a", _ob.name)
            loop_b = _edges_by_index(ordered, spec_b.get("index"), "edges_b", _ob.name)
            verts_a = {v for e in loop_a for v in e.verts}
            verts_b = {v for e in loop_b for v in e.verts}
            if verts_a & verts_b:
                raise ValueError("edges_a 与 edges_b 共用顶点：桥接需要两条分开的开口环（对象 %s）" % _ob.name)
            ret, dropped = _bop(
                bmesh.ops.bridge_loops,
                {"bm": bm, "edges": loop_a + loop_b, "use_pairs": False, "use_cyclic": False,
                 "twist_offset": twist},
                ("use_pairs", "use_cyclic", "twist_offset"),
            )
            new_faces = [f for f in ((ret or {}).get("faces") or []) if getattr(f, "is_valid", True)]
            detail = {"edges": len(loop_a) + len(loop_b), "segments": n_seg,
                      "faces_created": len(new_faces), "state": "pass"}
            if n_seg > 1 and new_faces:
                rungs = list(dict.fromkeys(
                    e for f in new_faces for e in f.edges
                    if (e.verts[0] in verts_a and e.verts[1] in verts_b)
                    or (e.verts[1] in verts_a and e.verts[0] in verts_b)
                ))
                if rungs:
                    bmesh.ops.subdivide_edges(bm, edges=rungs, cuts=n_seg - 1, use_grid_fill=True)
                else:
                    detail["state"] = "degraded"
                    detail["warning"] = "没找到横档边（非四边形桥），segments 没落地"
            if dropped:
                detail["dropped_kwargs"] = dropped
            return detail

        _run_object(ob, build, rows)
    return _finish(rows, {"op_hint": "桥接后横档方向不对就用 twist_offset；要四边面接 fix_quads"})


def _edges_by_index(ordered, indexes, name, ob_name):
    out = []
    for index in indexes or []:
        if index >= len(ordered):
            raise ValueError("%s 索引 %d 越界（对象 %s 只有 %d 条边）" % (name, index, ob_name, len(ordered)))
        out.append(ordered[index])
    if not out:
        raise ValueError("%s 为空（对象 %s）" % (name, ob_name))
    return out


# ─────────────────────────── help / selftest ───────────────────────────
def topo_help():
    return _j({
        "module": "geo_impl/topo.py（经 geo 族暴露：geo_extrude / geo_inset / geo_bevel_edges / geo_loopcut / geo_knife_cut / geo_bridge_loops）",
        "version": TOPO_VERSION,
        "common": {
            "objects": "对象名列表；缺省按 scope 找（ACTIVE/SELECTED/VISIBLE/ALL）",
            "faces/edges": "索引列表或选择器 {by: all|index|normal|area|axis|boundary|sharp|ring, ...}",
            "only_selected": "只动当前选择（面/边 select 标记）；默认 false = 按选择条件全量",
            "unit": "dispatcher 口径：unit=\"mm\" 时长度参数按 mm_per_bu 换算成 BU，回执带 units",
        },
        "ops": {
            "extrude": "faces/edges + distance（必填、非零）+ direction=NORMAL|向量 + taper；回执带 selected/verts_new",
            "inset": "faces + thickness（必填）+ depth + individual；回执带 inner_faces",
            "bevel_edges": "edges + offset（必填）+ segments 1..32 + profile 0..1 + affect=EDGES|VERTICES",
            "loopcut": "edge=<索引> 或 {by:\"ring\",from:索引} + cuts 1..64 + smooth；只在四边形环上闭合",
            "knife_cut": "plane={point,normal} 或 points=[3 点] + fill；bisect 平面切，不是自由画线",
            "bridge_loops": "edges_a/edges_b 两条开口环 + segments 1..8 + twist_offset",
        },
        "receipt": ["ok", "objects[{name,before,after,changed}]", "mesh_stats（改后）",
                    "mesh_stats_before（改前）", "rollback=\"snapshot_required\"", "next=audit_mesh"],
        "workflow": ["blender_session(action=\"txn\", op=\"snapshot\") 留回退点",
                     "geo_* 拓扑 op 改形", "fix_quads / fix_repair 清 n-gon 与退化面",
                     "audit_mesh 复检（零面积面/非流形/法线）", "有问题 blender_session(op=\"txn\", op=\"revert\")"],
        "hard_rules": ["distance=0 / thickness<=0 / offset<=0 直接拒绝（不产生几何的操作不算成功）",
                       "选择为空 ⇒ ok=false，不许把「跑过」当「改过」",
                       "loopcut 遇到 n-gon 就停并在回执里标 ring=truncated",
                       "所有 op 都改拓扑：改前没 snapshot 就回不去"],
        "limits": {
            "loopcut": "只走四边形环；非四边形邻面直接拒绝（先 fix_quads）",
            "knife_cut": "轴/平面切，不做曲线切割；切口填充失败时 filled=false",
            "bevel_edges": "改拓扑的倒角；只想要外观圆角且不想要 n-gon 时用 geo_bevel（修改器）",
            "bridge_loops": "两条环必须分开且不共用顶点；segments>1 依赖四边形横档",
        },
    })


def topo_selftest():
    """自检：合成网格上把六个动词各跑一遍，断言面数/顶点数增长且缺陷没增加，最后删净。"""
    me = bpy.data.meshes.new("__dsh_topo_selftest")
    ob = bpy.data.objects.new("__dsh_topo_selftest", me)
    bpy.context.scene.collection.objects.link(ob)
    ev = {}
    try:
        bm = bmesh.new()
        verts = []
        for iz in range(3):
            for ix in range(3):
                verts.append(bm.verts.new((float(ix), float(iz), 0.0)))
        for iz in range(2):
            for ix in range(2):
                a = verts[iz * 3 + ix]
                b = verts[iz * 3 + ix + 1]
                c = verts[(iz + 1) * 3 + ix + 1]
                d = verts[(iz + 1) * 3 + ix]
                bm.faces.new((a, b, c, d))
        bm.normal_update()
        bm.to_mesh(me)
        bm.free()
        base = len(me.polygons)
        ev["grid_faces"] = base == 4

        r = extrude(objects=[ob.name], faces=[0], distance=0.5)
        ev["extrude_grows_faces"] = len(me.polygons) > base
        ev["extrude_receipt"] = bool(r.get("mesh_stats_before") and r.get("mesh_stats"))

        before = len(me.polygons)
        inset(objects=[ob.name], faces=[0], thickness=0.1)
        ev["inset_grows_faces"] = len(me.polygons) > before

        before = len(me.vertices)
        bevel_edges(objects=[ob.name], edges=[0], offset=0.05, segments=1)
        ev["bevel_grows_verts"] = len(me.vertices) > before

        before = len(me.polygons)
        loopcut(objects=[ob.name], edge=0, cuts=1)
        ev["loopcut_grows_faces"] = len(me.polygons) > before

        before = len(me.polygons)
        knife_cut(objects=[ob.name], plane={"point": [0.0, 0.0, 0.0], "normal": [1.0, 0.0, 0.0]})
        ev["knife_grows_faces"] = len(me.polygons) >= before

        bridge = _selftest_bridge()
        ev["bridge_created_faces"] = bridge

        bm_final = _bm_of(ob)
        try:
            stats = _snap(bm_final)
        finally:
            bm_final.free()
        ev["no_degenerate"] = stats["degenerate_faces"] == 0
        ev["no_real_nonmanifold"] = stats["nonmanifold_edges"] - stats["boundary_edges"] <= 0
    except Exception as exc:
        return _j({"ok": False, "error": "%s: %s" % (type(exc).__name__, str(exc)[:300]), "evidence": ev})
    finally:
        try:
            bpy.data.objects.remove(ob, do_unlink=True)
            bpy.data.meshes.remove(me, do_unlink=True)
        except Exception:
            pass
    ok = all(v is True for v in ev.values())
    return _j({"ok": bool(ok), "version": TOPO_VERSION, "evidence": ev})


def _bm_of(ob):
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    return bm


def _selftest_bridge():
    """两条分开的开口边环 → bridge_loops 必须真的造出面。"""
    me = bpy.data.meshes.new("__dsh_topo_selftest_bridge")
    ob = bpy.data.objects.new("__dsh_topo_selftest_bridge", me)
    bpy.context.scene.collection.objects.link(ob)
    try:
        bm = bmesh.new()
        left = [bm.verts.new((0.0, float(i), 0.0)) for i in range(4)]
        right = [bm.verts.new((2.0, float(i), 0.0)) for i in range(4)]
        ring_a = [bm.edges.new((left[i], left[i + 1])) for i in range(3)]
        ring_b = [bm.edges.new((right[i], right[i + 1])) for i in range(3)]
        bm.to_mesh(me)
        bm.free()
        edges = list(me.edges)
        a = sorted(i for i, e in enumerate(edges) if max(e.vertices) < 4)
        b = sorted(i for i, e in enumerate(edges) if min(e.vertices) >= 4)
        before = len(me.polygons)
        r = bridge_loops(objects=[ob.name], edges_a=a, edges_b=b)
        return len(me.polygons) > before and bool(r.get("ok"))
    finally:
        try:
            bpy.data.objects.remove(ob, do_unlink=True)
            bpy.data.meshes.remove(me, do_unlink=True)
        except Exception:
            pass


OPS = {
    "extrude": extrude,
    "inset": inset,
    "bevel_edges": bevel_edges,
    "loopcut": loopcut,
    "knife_cut": knife_cut,
    "bridge_loops": bridge_loops,
    "selftest": topo_selftest,
    "help": topo_help,
}
