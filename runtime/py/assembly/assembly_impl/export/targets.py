# -*- coding: utf-8 -*-
"""asm_export 阶段 2：对象解析与导出前 gate。"""
from ..common import *  # noqa: F401,F403
from .helpers import *  # noqa: F401,F403
from ..gate import asm_gate
from ..merge import _merge_cleanup


def _asm_merge_targets(ctx):
    """merge 路径下的对象名解析；返回 (err, names)。"""
    merge_rec = ctx["merge_rec"]
    names = []
    if ctx["flags"]["dry_run"]:
        for p in merge_rec.get("parts") or []:
            tn = p.get("target_names") if isinstance(p, dict) else None
            if isinstance(tn, dict):
                names.extend(str(v) for v in tn.values())
        if not names:
            names = [str(x.get("object")) for x in (merge_rec.get("merged") or [])
                     if isinstance(x, dict) and x.get("object")]
        if not names:
            return _err("合并计划里没有可导出的对象（空合并）", merge=_asm_merge_slim(merge_rec)), None
        return None, names
    names = [str(x.get("object")) for x in (merge_rec.get("merged") or [])
             if isinstance(x, dict) and x.get("object")]
    if not names:
        return _err("合并完成但回执里没有 merged 对象（异常）", merge=_asm_merge_slim(merge_rec)), None
    return None, names


def _asm_merge_objs(ctx, names):
    """merge 路径的导出对象 = **本次合并产物**；显式 scope/objects 只用来过滤。

    旧行为：先算 merged 名字，然后又 _pick_objects(None, None) 把全场景 mesh 都捡进来 ——
    场景里原本的部件 + append 的副本一起导出（Case 07：8 objects / 1760 tris，预期 4 / 880）。
    返回 (err, objs, names)。
    """
    keep = [str(n) for n in names]
    if ctx.get("scope") is not None or ctx.get("objects") is not None:
        info = _pick_objects(ctx["scope"], ctx["objects"], include_hidden=False)
        if info.get("error"):
            return _err("scope/objects 解析失败：%s" % info["error"],
                        objects=info.get("names"), missing=info.get("missing")), None, None
        allowed = set(info["names"])
        keep = [n for n in keep if n in allowed]
        if not keep:
            return _err("merge 产物不在 scope/objects 里（不偷偷放宽成全场景导出）",
                        scope=ctx.get("scope"), objects=ctx.get("objects")), None, None
    objs, missing = [], []
    for n in keep:
        ob = bpy.data.objects.get(n)
        if ob is None or ob.type != "MESH":
            missing.append(n)
            continue
        objs.append(ob)
    if not objs:
        return _err("合并产物在场景里找不到 mesh 对象：%s" % missing[:6], missing=missing[:10]), None, None
    return None, objs, [str(o.name) for o in objs]


def _asm_restore_scene(ctx):
    """merge 导出后把**本次 append 的副本**从主场景撤掉（复用的场景部件不动）；返回 ctx。

    cleanup_scene=true 才做（默认 false = 旧行为：合并件留在场景里）。装配交付要的是
    产物文件，副本留在主场景会和用户已建好的同名部件叠成两份（#89）。
    """
    rec = {"ok": True, "removed": [], "skipped": None}
    if not ctx["flags"]["merge"] or ctx["flags"]["dry_run"]:
        rec["skipped"] = "merge=false 或 dry_run=true：没有 append 过任何东西"
        ctx["scene_cleanup"] = rec
        return ctx
    if not ctx.get("cleanup_scene"):
        rec["skipped"] = "cleanup_scene=false：保留本次 append 的合并件（旧行为）"
        ctx["scene_cleanup"] = rec
        return ctx
    objs = []
    for row in (ctx.get("merge_rec") or {}).get("merged") or []:
        if not isinstance(row, dict) or row.get("reused_from_scene"):
            continue
        ob = bpy.data.objects.get(str(row.get("object") or ""))
        if ob is not None:
            objs.append(ob)
    rec["removed"] = _merge_cleanup(objs)
    ctx["scene_cleanup"] = rec
    return ctx


def _asm_resolve_targets(ctx):
    """解析要导出的对象并算 gate；返回 (err, ctx)。"""
    flags = ctx["flags"]
    merge, dry_run = flags["merge"], flags["dry_run"]
    names, objs = [], []
    if merge:
        err, names = _asm_merge_targets(ctx)
        if err:
            return err, None
        if not dry_run:
            err, objs, names = _asm_merge_objs(ctx, names)
            if err:
                return err, None
    else:
        info = _pick_objects(ctx["scope"], ctx["objects"], include_hidden=False)
        if info.get("error"):
            return _err(info["error"], objects=info.get("names"), missing=info.get("missing"),
                        hint="空场景/坏参数必须失败；确认对象名/集合名"), None
        names = list(info["names"])
        objs = list(info["objects"])
    gate = None
    if merge and isinstance(ctx["merge_rec"].get("gate"), dict):
        gate = ctx["merge_rec"].get("gate")
    elif not (merge and dry_run):
        try:
            raw_g = asm_gate(objects=list(names), manifest=ctx["m"], summary_only=True, strict=True)
            gate = json.loads(raw_g) if isinstance(raw_g, str) else raw_g
        except Exception as e:
            gate = {"ok": False, "verdict": "degraded",
                    "error": "asm_gate 异常: %s: %s" % (type(e).__name__, str(e)[:200])}
    ctx.update({"names": names, "objs": objs, "gate": gate})
    return None, ctx
