# -*- coding: utf-8 -*-
"""DSH 事务 / 回滚（v0.7.0）—— 两级：文件级快照 + 对象级 mark/revert。

API 挂 K.dsh_txn_api。设计取舍（按外部反馈"没有事务/回滚"落地）：

  文件级  snapshot(label) / restore(label, into="auto", backup=True)
      snapshot 用 bpy.ops.wm.save_as_mainfile(copy=True) —— **不改当前 filepath**，
      文件落在 <K.out_dir>/snapshots/NN_<label>.blend，并把"取快照时的 filepath"记进记录。
      目录布局 / 清单（manifest.json）/ list·resolve·prune **全部来自 core/snapshots.py**：
      与 blender_run(action="worker", op="checkpoint") 的 <frame_dir>/dsh-checkpoints 共用同一份
      存储层，两边 list 都看得见对方已有的旧快照（旧的 <label>.blend 与旧 index.json 也读得懂）。
      适用："整个场景推倒重来之前先留个点"；代价：MB 级写盘（大场景明显）。

      restore 的 filepath 语义（v4 修，外部反馈：老版本 restore 之后"一保存就写进快照目录"）：
        open_mainfile(快照) 会把**整个会话**搬到快照文件上，bpy.data.filepath 随之变成快照路径 ——
        原文件其实一直在原地没动，但之后任何保存都会落进 snapshots/，语义意外。现在：
        · into="auto"（默认）：载入快照后**回到快照的出处文件**（记录里的 filepath，其次当前文件），
          即"恢复进原文件"；会话仍挂在自己的工程上，保存就存回原处。
        · into="snapshot"：非破坏模式 —— 只载入快照、**一个字节都不写原文件**，
          会话明确停在快照路径上，回执给 next_save_goes_to 提醒保存会落哪。
        · into="original"：要求必须有可回写的原文件，没有就 ok:false（不静默降级）。
        兜不到目标（未保存场景 / 快照与会话都在快照目录里）时**不乱写**：保持快照路径 + 明确告警。
        backup=True（默认）：restore 之前自动留一份 pre_restore 快照（restore 会丢当前未保存状态）；
        会话脏且要覆盖原文件时，另存一份原文件的**磁盘副本**（_pre_restore_file_*）—— 两者都可 list/restore 回来。

  对象级  mark(label, objects=[...]) / revert(label)
      只把对象的 transform / 材质槽 / 可见性 / 修改器参数记进内存（JSON 友好），revert 就地回写。
      适用："只改一处再对比"；**边界：不含拓扑改动**（Boolean / 合并 / 删面之后回不去），
      也不含 uv / 顶点位置变化 —— 需要那种级别的回滚请用文件级快照。

  待定编辑（v0.9.0 / #12）  edit_begin / edit_check / edit_accept / edit_revert / edit_status
      把"改一步看一眼"升格成协议：**编辑必须先验证再接受**（上游 Procedura src/tools/edit-transaction.ts
      的 accept_edit / revert_edit 落地到 bpy）。
        edit_begin(label, op, targets, note)  → 记下目标对象当时的 transform/材质/可见性快照，挂一条 pending
        edit_check(kind, result, note)        → 登记一次复核（kind = audit / qc / measure / render ...）
        edit_accept(verified)                 → verified **必填**（一行说清"看了什么、确认了什么"），
                                                且**至少一条 check** 才放行；通过后清 pending、入历史
        edit_revert(why)                      → why 必填；回滚到 begin 时的对象状态；
                                                **免预算但有上限**（口径见 _txn_revert_cap：上限 = max(2, 历史步数)），
                                                并防"改一次撤一次"的抖动（同 label 连续 revert 直接拒）
        edit_status()                         → 当前 pending（label/目标/开始时间/check 数）+ 接受/撤销计数 + 剩余额度
      **同一时间只允许一条 pending**：已有 pending 时 edit_begin 返回 ok:false，让调用者先 accept 或 revert。
      与文件级快照的关系：edit_begin **不做** .blend 快照（大场景有 MB 级写盘成本）；但在返回体里给提示 ——
      **拓扑类改动（Boolean / 合并 / 删面 / apply_transform）必须先 t_snapshot(...) 留文件级回退点**，
      因为对象级快照回不去拓扑。

用法（GUI 或 headless 都能跑）：
    K.dsh_txn_api["snapshot"]("before_join")
    K.dsh_txn_api["mark"]("iter7", ["Cube", "Wheel_L"])
    ... 改动 ...
    K.dsh_txn_api["revert"]("iter7")     # 快速回到 mark 时的状态
    K.dsh_txn_api["restore"]("before_join")                  # 默认：载入快照并写回原文件（可 undo）
    K.dsh_txn_api["restore"]("before_join", into="snapshot") # 只看一眼：非破坏，不碰原文件

    # 待定编辑（#12）：改 → 复核 → 接受 / 撤销
    K.dsh_txn_api["edit_begin"]("tenon_12mm", "edit", ["Backrest"])
    ... 改 ...
    K.dsh_txn_api["edit_check"]("render", {"view": "iso", "note": "头进去了"})
    K.dsh_txn_api["edit_accept"]("iso 视角比对目标：榫头进 12mm，方向对，无脱离")
"""
import bpy
import hashlib
import json
import os
import time

TXN_VERSION = 5  # v5：对象级 revert 的拓扑指纹（verts/edges/polys/loops/uv_layers/topology_hash）+ strict 生效

# 对象级回滚的边界（原文照抄给调用者，别让人以为 revert 能回去拓扑）
_TXN_BOUNDARY = ("对象级快照/回滚覆盖 transform / 材质槽 / 可见性 / 修改器开关；"
            "不含拓扑（Boolean / 合并 / 删面 / apply_transform）、UV、顶点位置 —— "
            "那类改动会被**拓扑指纹**拦下（blocked），请先 t_snapshot(...) 用文件级回退点")
# 拓扑指纹：记进快照、revert 前逐项比对（material_slots 只记录不拦 —— 槽位是能就地补回来的）
_TXN_FINGERPRINT_KEYS = ("verts", "edges", "polys", "loops", "uv_layers", "topology_hash")
# 撤销额度下限：保证新会话至少能"改一次 → 撤一次"（上游 = Math.max(2, maxRefineSteps)）
_TXN_REVERT_FLOOR = 2
# 复核 kind 的已知取值（非标准 kind 仍记账，但会回一句"非标准"）
_TXN_CHECK_KINDS = ("audit", "qc", "measure", "render", "read", "compare", "other")


import sys as _sys_kit
_KIT = getattr(_sys_kit.modules.get("dsh_rt_kernel"), "dsh_kit", None)
if _KIT is None:
    raise RuntimeError("txn 需要共享内核 K.dsh_kit（由 KERNEL_BOOTSTRAP 注入）")


def _snapshots():
    """唯一存储层（core/snapshots.py）——**按文件路径**加载。

    KERNEL_BOOTSTRAP 是用 exec 注入模块的（没有 __package__），相对导入在这里不可用；
    worker.py 也是同样的加载方式，两边拿到同一个 sys.modules["dsh_snapshots"]。
    """
    import sys
    mod = sys.modules.get("dsh_snapshots")
    if mod is not None:
        return mod
    import importlib.util
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "snapshots.py")
    spec = importlib.util.spec_from_file_location("dsh_snapshots", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("回退点存储层缺失：%s" % path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["dsh_snapshots"] = mod
    spec.loader.exec_module(mod)
    return mod


_SNAP = _snapshots()


def _txn_j(o):
    return json.dumps(o, ensure_ascii=False, default=str)


def _txn_kernel():
    import sys
    return sys.modules.get("dsh_rt_kernel")


def _txn_store():
    K = _txn_kernel()
    if K is None:
        raise RuntimeError("需要持久内核 K（走 blender_rt_* 通道）")
    if not hasattr(K, "dsh_txn"):
        K.dsh_txn = {"snapshots": {}, "marks": {}}
    st = K.dsh_txn
    # v3 新键用 setdefault 补 —— K 跨调用/跨重载存活，老会话里的 store 可能还是 v2 的形状
    st.setdefault("snapshots", {})
    st.setdefault("marks", {})
    st.setdefault("pending", None)        # 当前待定编辑（同一时间最多一条）
    st.setdefault("edits", [])            # 已落定的编辑历史（accepted / reverted 各一条）
    st.setdefault("edit_steps", 0)        # edit_begin 的累计次数 —— "历史步数"的唯一口径
    st.setdefault("accepted", 0)
    st.setdefault("reverted", 0)
    st.setdefault("last_action", None)    # {"kind": "accept"|"revert", "label": ...} → 防抖判据
    return st


def _txn_out_dir():
    K = _txn_kernel()
    d = getattr(K, "out_dir", None) or os.path.join(os.path.expanduser("~"), "dsh_out")
    return d


def _txn_now():
    return time.strftime("%Y-%m-%d %H:%M:%S")


# ---------------------------------------------------------------- 文件级
# 存储层不在这里：目录布局 / 清单格式（manifest.json）/ list·resolve·prune 全在
# core/snapshots.py，与 blender_run(op=checkpoint) 的 worker 回退点共用**同一份**实现。
# 本文件只保留 txn 特有的语义：into= 的 filepath 归宿、restore 前的自动备份、容量上限。

def _txn_snap_store():
    """txn 侧视图：主目录 <out>/snapshots（唯一写点）+ **只读**兼容 worker 的 dsh-checkpoints。

    worker 侧目录按两个锚点各算一次：K.out_dir（= 启动器注入的 frame dir，GUI/headless/worker 同一个）
    与 worker.py 自己的默认值（--frame-dir / DSH_WORKER_FRAME_DIR / 临时目录）；Store 会去重，
    所以正常情况下就是一个目录，锚点分叉时两个都看得见（只读）。
    """
    return _SNAP.Store(_SNAP.txn_dir(_txn_out_dir()),
                       legacy=[_SNAP.worker_dir(frame_dir=_txn_out_dir()), _SNAP.worker_dir()],
                       source="txn")


def _txn_sync_snapshots(store, st=None):
    """把合并视图镜像进 K.dsh_txn["snapshots"]（老会话/用户脚本读这个键，不能突然空掉）。"""
    st = st if st is not None else _txn_store()
    st["snapshots"] = dict(store.by_label())
    return st["snapshots"]


def _txn_under_any(path, dirs):
    """path 是否落在任一快照目录里 —— restore 的回写目标不许是插件自己造的快照目录。"""
    for d in (dirs if isinstance(dirs, (list, tuple, set)) else [dirs]):
        if d and _SNAP.under(path, d):
            return True
    return False


def _txn_same_path(a, b):
    try:
        return os.path.normcase(os.path.abspath(str(a))) == os.path.normcase(os.path.abspath(str(b)))
    except Exception:
        return False


def _txn_backup_now(store, label, note):
    """把**当前会话状态**存成一份快照（restore 之前的 undo 点）。"""
    return store.write(label, lambda path: bpy.ops.wm.save_as_mainfile(filepath=path, copy=True),
                       note=note, objects=len(bpy.data.objects),
                       origin=str(bpy.data.filepath or ""), auto=True, kind="pre_restore_backup")


def _txn_backup_file(store, src, label, note):
    """把**磁盘上的原文件**另存一份（会话脏时它和内存态不是一回事，覆盖前必须留底）。"""
    return store.copy_in(src, label, note=note, kind="pre_restore_disk_backup",
                         origin=str(src), objects=len(bpy.data.objects))


def t_snapshot(label=None, note=""):
    store = _txn_snap_store()
    name = str(label) if label else time.strftime("snap_%Y%m%d_%H%M%S")
    attempted = {"path": ""}

    def _saver(path):
        attempted["path"] = path
        bpy.ops.wm.save_as_mainfile(filepath=path, copy=True)

    try:
        rec = store.write(name, _saver, note=note, objects=len(bpy.data.objects),
                          origin=str(bpy.data.filepath or ""),
                          # v4：记下"取快照时的 filepath" —— restore 按它把会话放回原文件
                          meta={"unsaved": (not bpy.data.filepath)})
    except Exception as e:
        return _txn_j({"ok": False, "error": "%s: %s" % (type(e).__name__, e),
                       "path": attempted["path"] or os.path.join(store.primary, name + ".blend")})
    st = _txn_store()
    # 容量上限：快照落 AppData，单档 ~10 MB；不设上限时一个下午就几十档（反馈 8-3）。
    # 默认保留最近 20 档 / 1024 MB，可用 DSH_TXN_KEEP / DSH_TXN_MAX_MB 调整。
    removed = _txn_autoprune(store)
    _txn_sync_snapshots(store, st)
    out = {"ok": True, "snapshot": rec, "total": len(st["snapshots"]),
           "auto_pruned": removed, "keep": _txn_keep(), "max_mb": _txn_max_mb(),
           "snapshot_dir": store.primary, "manifest": os.path.join(store.primary, _SNAP.MANIFEST_NAME),
           "store": "unified", "dirs": store.dirs()}
    if store.warnings:
        out["warnings"] = list(store.warnings)
    return _txn_j(out)


_TXN_INTO = ("auto", "original", "snapshot")


def _txn_restore_target(rec, before, snap_dirs):
    """回写目标：优先快照的出处文件，其次会话当前文件；两者都在快照目录里 → 没有目标。

    顺序有讲究：先看快照记的出处。用户可能已经开了**别的**工程再 restore ——
    那时把快照内容写进"当前文件"等于毁掉另一个工程，写回出处才对。
    """
    for cand, src in ((str(rec.get("filepath") or ""), "snapshot_filepath"),
                      (str(before or ""), "session_filepath")):
        if cand and not _txn_under_any(cand, snap_dirs):
            return cand, src
    return "", ""


def t_restore(label, into="auto", backup=True):
    """载入快照。into="auto"（默认）载入后回到快照的出处文件；"snapshot" 只载入不写原文件。

    v4 修的是 filepath 语义：老版本 open_mainfile 之后会话挂在 snapshots/<label>.blend 上，
    用户一保存就写进快照目录（原文件明明还在）。见文件头"文件级"一节。
    """
    store = _txn_snap_store()
    st = _txn_store()
    # 查找与"文件还在不在"的校验走统一存储层（错误语义两边一份，不静默降级）
    rec, err = store.resolve_for_restore(label, "没有这个快照: %s", "快照文件不存在: %s")
    if err:
        return _txn_j(err)
    path = rec["path"]

    into = str(into or "auto").strip().lower()
    if into not in _TXN_INTO:
        return _txn_j({"ok": False, "error": "into 只认 auto / original / snapshot", "given": into,
                       "into_allowed": list(_TXN_INTO)})

    before = str(bpy.data.filepath or "")
    dirty = bool(getattr(bpy.data, "is_dirty", False))
    snap_dirs = store.dirs()
    target, target_src = ("", "") if into == "snapshot" else _txn_restore_target(rec, before, snap_dirs)
    if into == "original" and not target:
        return _txn_j({"ok": False,
                       "error": "没有可回写的原文件（快照记录与会话都没有非快照路径）；要看一眼用 into='snapshot'",
                       "filepath_before": before, "snapshot_filepath": str(rec.get("filepath") or "")})

    # ① 安全网：restore 会丢掉当前未保存状态 —— 先留 undo 点
    bk, bk_err, disk_bk, disk_err = None, None, None, None
    if backup:
        stamp = time.strftime("%Y%m%d_%H%M%S")
        try:
            bk = _txn_backup_now(store, "_pre_restore_%s_%s" % (str(label), stamp),
                                 "restore '%s' 前自动备份（会话被替换前的状态）" % label)
        except Exception as e:
            bk_err = "%s: %s" % (type(e).__name__, e)
        # 会话脏 ⇒ 内存态 ≠ 磁盘原文件；要覆盖原文件的话，磁盘那份也得留底
        if target and dirty and os.path.isfile(target):
            try:
                disk_bk = _txn_backup_file(store, target, "_pre_restore_file_%s_%s" % (str(label), stamp),
                                           "原文件磁盘副本（restore 覆盖前）")
            except Exception as e:
                disk_err = "%s: %s" % (type(e).__name__, e)

    # ② 载入快照（统一实现：失败一律结构化报错）
    opened = _SNAP.open_snapshot(rec, lambda p: bpy.ops.wm.open_mainfile(filepath=p))
    if opened.get("ok") is not True:
        return _txn_j({"ok": False, "error": opened.get("error"),
                       "error_code": opened.get("error_code"), "path": path,
                       "filepath_before": before, "backup": bk, "backup_error": bk_err})
    loaded_ms = opened.get("ms")

    # ③ 把会话放回原文件（into="snapshot" 时不做，只把"保存会落哪"讲清楚）
    wrote, write_err = False, None
    if target:
        try:
            bpy.ops.wm.save_as_mainfile(filepath=target)
            wrote = True
        except Exception as e:
            write_err = "%s: %s" % (type(e).__name__, e)
    after = str(bpy.data.filepath or "")
    note = []
    if wrote:
        note.append("已用快照恢复并把会话放回原文件 %s（之后的保存落回这里，不再写进快照目录）" % target)
        if target_src == "snapshot_filepath" and before and not _txn_same_path(before, target):
            note.append("注意：恢复前会话挂在 %s，已切回快照的出处文件" % before)
        if bk is None:
            note.append("⚠ 未能留下 restore 前的备份（%s）—— 快照前的未保存改动已丢失" % (bk_err or "backup=False"))
        else:
            note.append("restore 前的状态已备份为快照 %s（可 restore 回来）" % bk.get("label"))
        if disk_bk:
            note.append("原文件磁盘副本：%s" % disk_bk.get("label"))
    else:
        note.append("快照已载入，但**没有**可回写的原文件 —— 当前会话挂在快照文件上，"
                    "现在保存会写进快照目录（%s）；要落到自己的工程请显式另存" % (after or path))
        if bk is not None:
            note.append("restore 前的状态已备份为快照 %s" % bk.get("label"))

    _txn_sync_snapshots(store, st)
    out = {"ok": True, "restored": rec, "ms": loaded_ms, "objects": len(bpy.data.objects),
           "into": into, "wrote_to_original": wrote, "target": (target or None),
           "target_source": (target_src or None), "filepath_before": before,
           "filepath": after, "next_save_goes_to": after,
           "backup": bk, "backup_error": bk_err, "on_disk_backup": disk_bk, "on_disk_backup_error": disk_err,
           "store": "unified", "dirs": snap_dirs, "warning": " ".join(note)}
    if write_err:
        out["ok"] = False
        out["error"] = "快照已载入，但写回原文件失败：%s（会话仍在快照路径 %s）" % (write_err, after)
    return _txn_j(out)


def t_list():
    store = _txn_snap_store()
    st = _txn_store()
    rows = store.rows()
    st["snapshots"] = latest = _SNAP.latest_by_label(rows)
    out = {"ok": True, "snapshots": sorted(latest.values(), key=_SNAP.sort_key),
           "marks": sorted(st["marks"]), "out_dir": _txn_out_dir(),
           "snapshot_dir": store.primary, "store": "unified", "dirs": store.dirs(),
           "count": len(latest), "labels": sorted(latest), "stack": rows}
    if store.warnings:
        out["warnings"] = list(store.warnings)
    return _txn_j(out)


def _txn_keep():
    try:
        return max(1, int(os.environ.get("DSH_TXN_KEEP") or 20))
    except Exception:
        return 20


def _txn_max_mb():
    try:
        return max(16, int(os.environ.get("DSH_TXN_MAX_MB") or 1024))
    except Exception:
        return 1024


def _txn_autoprune(store=None, keep=None, max_mb=None):
    """按档数与总容量回收最老的快照（**只**删主目录里的文件；兼容目录只读，一个字节都不动）。"""
    store = store or _txn_snap_store()
    res = store.prune(keep=max(1, int(keep or _txn_keep())), max_mb=max(16, int(max_mb or _txn_max_mb())))
    return res["removed"]


def t_prune(keep=5):
    store = _txn_snap_store()
    st = _txn_store()
    keep = max(1, int(keep or 5))
    res = store.prune(keep=keep)
    _txn_sync_snapshots(store, st)
    out = {"ok": True, "removed": res["removed"], "kept": sorted(st["snapshots"]),
           "snapshot_dir": store.primary, "keep": keep,
           "max_mb": _txn_max_mb(), "auto_keep": _txn_keep(),
           "store": "unified", "dirs": store.dirs(),
           "deleted": res["deleted"], "skipped": res["skipped"]}
    if store.warnings:
        out["warnings"] = list(store.warnings)
    return _txn_j(out)
# ---------------------------------------------------------------- 对象级

def _txn_topo_hash(me):
    """网格拓扑指纹：排序后的边集 + 每个面的 loop 数（安置化后在 Blender 进程内可复现）。

    为什么不能只比顶点数：三角化（6→12 面）与删面（6→5 面）顶点数都不变 —— 实测
    旧实现把这两类改动判成"没变"，回执 ok=true 却一点没回。边集哈希把这两类都抓住。
    """
    h = hashlib.sha1()
    try:
        for a, b in sorted(tuple(sorted((int(e.vertices[0]), int(e.vertices[1])))) for e in me.edges):
            h.update(("%d:%d;" % (a, b)).encode("ascii"))
        h.update(("P%d;" % len(me.polygons)).encode("ascii"))
        for p in me.polygons:
            h.update(("%d;" % int(p.loop_total)).encode("ascii"))
    except Exception:
        h.update(b"unavailable")
    return h.hexdigest()[:16]


def _txn_mesh_fingerprint(ob):
    me = ob.data
    return {
        "verts": len(me.vertices),
        "edges": len(me.edges),
        "polys": len(me.polygons),
        "loops": len(me.loops),
        "uv_layers": len(me.uv_layers),
        "material_slots": len(me.materials),
        "topology_hash": _txn_topo_hash(me),
    }


def _txn_fingerprint_diffs(snap, ob):
    """比对快照与现状 → ["polys 6->12", "uv_layers 0->1"] 这类可读差异。"""
    if ob is None or ob.type != "MESH" or ob.data is None:
        return []
    now = _txn_mesh_fingerprint(ob)
    diffs = []
    for key in _TXN_FINGERPRINT_KEYS:
        before = snap.get(key)
        if before is None:
            continue  # 老快照没这项（v4 只记 verts/polys）→ 不制造假阳性
        after = now.get(key)
        if after != before:
            diffs.append("%s %s->%s" % (key, before, after))
    return diffs


def _txn_snap_obj(ob):
    d = {
        "name": ob.name,
        "loc": [round(v, 6) for v in ob.location],
        "rot": [round(v, 6) for v in ob.rotation_euler],
        "scale": [round(v, 6) for v in ob.scale],
        "hide_viewport": bool(ob.hide_viewport),
        "hide_render": bool(ob.hide_render),
        "hide_get": bool(ob.hide_get()) if hasattr(ob, "hide_get") else None,
        "materials": [m.name if m else None for m in ob.data.materials] if getattr(ob, "data", None) and hasattr(ob.data, "materials") else None,
        "modifiers": [{"name": m.name, "type": m.type, "show_viewport": bool(m.show_viewport),
                       "show_render": bool(m.show_render)} for m in ob.modifiers],
    }
    if ob.type == "MESH" and ob.data is not None:
        d.update(_txn_mesh_fingerprint(ob))
        d["fingerprint"] = {k: d[k] for k in _TXN_FINGERPRINT_KEYS + ("material_slots",)}
    return d


def t_mark(label, objects=None):
    st = _txn_store()
    name = str(label)
    if objects:
        obs = [bpy.data.objects.get(str(n)) for n in objects]
        obs = [o for o in obs if o is not None]
    else:
        obs = [o for o in bpy.data.objects]
    rec = {"label": name, "t": _txn_now(), "objects": {o.name: _txn_snap_obj(o) for o in obs},
           "count": len(obs), "scene": bpy.context.scene.name if bpy.context.scene else None}
    st["marks"][name] = rec
    return _txn_j({"ok": True, "mark": name, "objects": len(obs),
                   "fingerprint": list(_TXN_FINGERPRINT_KEYS),
                   "note": "对象级：回写 transform/材质/可见性/修改器开关；拓扑改动由指纹拦截并报 blocked（strict=True 时 ok=false）"})


def _txn_restore_objects(objects_snap):
    """把 {对象名: _txn_snap_obj 记录} 就地回写 → (changed, missing, blocked)。

    边界：只回写 transform / 材质槽 / 可见性 / 修改器开关；**拓扑变过的对象跳过并报告**
    （v5：按拓扑指纹逐项比对 verts/edges/polys/loops/uv_layers/topology_hash —— 只比顶点数会漏掉
    三角化与删面；硬写会把材质槽错位）。t_revert 与 edit_revert 共用这一份实现。
    """
    changed, missing, blocked = [], [], []
    for oname, snap in (objects_snap or {}).items():
        ob = bpy.data.objects.get(oname)
        if ob is None:
            missing.append(oname)
            continue
        if snap.get("verts") is not None and ob.type == "MESH" and ob.data is not None:
            diffs = _txn_fingerprint_diffs(snap, ob)
            if diffs:
                blocked.append({"name": oname, "why": "拓扑指纹已变（%s）" % "；".join(diffs),
                                "diffs": diffs})
                continue
        before = _txn_snap_obj(ob)
        try:
            ob.location = snap["loc"]
            ob.rotation_euler = snap["rot"]
            ob.scale = snap["scale"]
            ob.hide_viewport = snap["hide_viewport"]
            ob.hide_render = snap["hide_render"]
            if snap.get("hide_get") is not None and hasattr(ob, "hide_set"):
                ob.hide_set(snap["hide_get"])
            if snap.get("materials") is not None and getattr(ob, "data", None) is not None and hasattr(ob.data, "materials"):
                mats = ob.data.materials
                for i, mname in enumerate(snap["materials"]):
                    m = bpy.data.materials.get(mname) if mname else None
                    if i < len(mats):
                        mats[i] = m
                    else:
                        mats.append(m)          # 槽被删掉过 → 补回原位（不补就"回滚不完整"）
                while len(mats) > len(snap["materials"]):
                    try:
                        mats.pop(index=len(mats) - 1)   # 多出来的槽（编辑时加的）也撤掉
                    except Exception:
                        break
            for mi, msnap in enumerate(snap.get("modifiers") or []):
                if mi < len(ob.modifiers):
                    ob.modifiers[mi].show_viewport = msnap["show_viewport"]
                    ob.modifiers[mi].show_render = msnap["show_render"]
        except Exception as e:
            blocked.append({"name": oname, "why": "%s: %s" % (type(e).__name__, e)})
            continue
        after = _txn_snap_obj(ob)
        if json.dumps(before, sort_keys=True) != json.dumps(after, sort_keys=True):
            changed.append(oname)
    return changed, missing, blocked


def t_revert(label, strict=False):
    """回滚到 mark 时的对象状态。

    strict=True：任一对象的拓扑指纹不匹配 → ok=False（调用方必须能一眼区分"全回了"与"跳过了一半"）。
    strict=False（默认）：ok 只表示"命令执行成功"，拓扑变过的对象仍列在 blocked / blocked_reason 里。
    """
    st = _txn_store()
    rec = st["marks"].get(str(label))
    if not rec:
        return _txn_j({"ok": False, "error": "没有这个 mark: %s" % label, "have": sorted(st["marks"])})
    changed, missing, blocked = _txn_restore_objects(rec["objects"])
    bpy.context.view_layer.update()
    reasons = []
    for b in blocked:
        diffs = b.get("diffs") or []
        if diffs:
            reasons.extend("%s: %s" % (b.get("name"), d) for d in diffs)
        else:
            reasons.append("%s: %s" % (b.get("name"), b.get("why")))
    blocked_count = len(blocked)
    ok = not (bool(strict) and blocked_count > 0)
    return _txn_j({"ok": bool(ok), "reverted": str(label), "changed": changed, "changed_count": len(changed),
               "missing_objects": missing, "blocked": blocked, "blocked_count": blocked_count,
               "blocked_reason": reasons, "strict": bool(strict),
               "fingerprint": list(_TXN_FINGERPRINT_KEYS),
               "ok_meaning": ("ok 只表示命令执行成功；strict=True 时 ok=False 表示有对象因拓扑变更被跳过"
                              if strict else
                              "ok 只表示命令执行成功 —— 回滚是否完整要看 blocked / blocked_reason"),
               "rollback": {"boundary": _TXN_BOUNDARY,
                            "snapshot_required_for": ["boolean", "join", "hole_cut", "slots_cut",
                                                      "delete_faces", "transform_apply"]},
               "boundary": _TXN_BOUNDARY})


def t_marks():
    st = _txn_store()
    return _txn_j({"ok": True, "marks": [{"label": k, "objects": v["count"], "t": v["t"]} for k, v in st["marks"].items()]})


def t_drop(label):
    st = _txn_store()
    hit = st["marks"].pop(str(label), None)
    return _txn_j({"ok": True, "dropped": bool(hit), "label": str(label), "remaining": sorted(st["marks"])})


# ---------------------------------------------------------------- 待定编辑（v0.9.0 / #12）

def _txn_revert_cap(steps, explicit=None):
    """撤销额度上限 —— "免预算但有上限"里的那个上限（取值口径写死在这里，并随每次返回回传）。

        cap = 显式参数 cap（给了且 >= 1 时优先）
              否则 max(_TXN_REVERT_FLOOR, 已 edit_begin 的历史步数)

    为什么这么取：上游 edit-transaction.ts 是 `Math.max(2, maxRefineSteps)` —— 干得越多、允许返工越多；
    下限 2 保证**新会话**至少能"改一次 → 撤一次"（不然第一次就撤不动，协议等于没有）；
    上限跟着步数增长而不是钉死常数，长会话里不会因为早先抖过一次就永久失去撤销权。
    防抖（同 label 连续 revert）是另一条独立闸门，不占用这里的额度。
    """
    if explicit is not None:
        try:
            return max(1, int(explicit))
        except Exception:
            pass
    try:
        return max(_TXN_REVERT_FLOOR, int(steps or 0))
    except Exception:
        return _TXN_REVERT_FLOOR


def _txn_pending_view(st):
    """pending 的可读摘要（给 edit_status / 拒绝信息复用）。"""
    p = st.get("pending")
    if not p:
        return None
    return {"label": p["label"], "op": p["op"], "targets": list(p["targets"]), "objects": p["count"],
            "started": p["t"], "age_ms": int((time.perf_counter() - p["t0"]) * 1000),
            "checks": len(p["checks"]), "check_kinds": [c["kind"] for c in p["checks"]],
            "note": p["note"], "scene": p["scene"]}


def t_edit_begin(label, op="edit", targets=None, note=""):
    """开始一次待定编辑：记目标对象的 transform/材质/可见性快照 + 挂 pending（同一时间只允许一条）。

    **不做** .blend 快照（大场景 MB 级成本）—— 要文件级回退点请先 t_snapshot()；
    拓扑类改动（Boolean / 合并 / 删面 / apply_transform）**必须**走 t_snapshot，对象级回不去拓扑。
    """
    st = _txn_store()
    if st.get("pending"):
        p = st["pending"]
        return _txn_j({"ok": False, "error": "已有 pending 编辑（label=%s）—— 先 edit_accept 或 edit_revert，一次只允许一条" % p.get("label"),
                   "pending": _txn_pending_view(st), "hint": "edit_status() 看当前 pending"})
    name = str(label).strip() if label is not None else ""
    if not name:
        return _txn_j({"ok": False, "error": "label 必填（空 label 在历史里对不上号）"})
    missing = []
    if targets:
        want = [str(x) for x in (targets if isinstance(targets, (list, tuple)) else [targets])]
        got = []
        for n in want:
            o = bpy.data.objects.get(n)
            if o is None:
                missing.append(n)
            else:
                got.append(o)
    else:
        got = [o for o in bpy.context.scene.objects]
    if not got:
        return _txn_j({"ok": False, "error": "没有可用目标对象（targets 全不存在，或场景里没有对象）",
                   "targets": targets, "missing_targets": missing})
    rec = {"label": name, "op": str(op or "edit"), "note": str(note), "t": _txn_now(), "t0": time.perf_counter(),
           "targets": [o.name for o in got], "objects": {o.name: _txn_snap_obj(o) for o in got}, "count": len(got),
           "checks": [], "scene": bpy.context.scene.name if bpy.context.scene else None}
    st["pending"] = rec
    st["edit_steps"] = int(st.get("edit_steps", 0)) + 1
    return _txn_j({"ok": True, "pending": True, "label": name, "op": rec["op"], "objects": len(got),
               "targets": rec["targets"], "missing_targets": missing, "checks": 0,
               "steps": st["edit_steps"], "revert_cap": _txn_revert_cap(st["edit_steps"]),
               "hint": "改完先 edit_check(kind='audit'|'qc'|'measure') 再 edit_accept(verified='...')",
               "hint_topology": "要文件级回退点就先 t_snapshot(label)；拓扑类改动（Boolean/合并/删面）对象级回不去",
               "boundary": _TXN_BOUNDARY})


def t_edit_check(kind, result=None, note=""):
    """登记一次编辑后的复核（kind = audit / qc / measure / render / read / compare / other）。

    edit_accept 要求**至少一条** check —— 这就是"先编译+看过再接受"的那道门。
    """
    st = _txn_store()
    p = st.get("pending")
    if not p:
        return _txn_j({"ok": False, "error": "没有 pending 编辑 —— 先 edit_begin(label, targets=[...])"})
    k = str(kind).strip() if kind is not None else ""
    if not k:
        return _txn_j({"ok": False, "error": "kind 必填（audit / qc / measure / render ...）", "known": list(_TXN_CHECK_KINDS)})
    if isinstance(result, str):
        try:
            result = json.loads(result)
        except Exception:
            pass
    p["checks"].append({"seq": len(p["checks"]) + 1, "kind": k, "result": result, "note": str(note), "t": _txn_now()})
    out = {"ok": True, "label": p["label"], "checks": len(p["checks"]), "kinds": [c["kind"] for c in p["checks"]]}
    if k not in _TXN_CHECK_KINDS:
        out["unknown_kind"] = "非标准 kind=%s（仍记账；标准取值 %s）" % (k, "/".join(_TXN_CHECK_KINDS))
    return _txn_j(out)


def t_edit_accept(verified):
    """接受待定编辑：`verified` 必填（一行说清"看了什么、确认了什么"），且必须已有 check 记录。

    空字符串 / 纯空白直接拒；没有 edit_check 记录拒（报"还没复核，先跑 audit/qc"）。
    """
    st = _txn_store()
    p = st.get("pending")
    if not p:
        return _txn_j({"ok": False, "error": "没有 pending 编辑可接受 —— 先 edit_begin + 改动"})
    v = str(verified).strip() if verified is not None else ""
    if not v:
        return _txn_j({"ok": False, "error": "verified 必填：一行写清'看了什么、确认了什么'（空字符串不接受）",
                   "want": "例如 verified='iso 视角比对目标：榫头进 12mm、方向对、无脱离'", "label": p["label"]})
    if not p["checks"]:
        return _txn_j({"ok": False, "error": "还没复核，先跑 audit/qc —— 编辑必须先验证再接受（edit_check(kind=...) 至少一条）",
                   "label": p["label"], "checks": 0,
                   "hint": "edit_check('audit', result={...}) 或 edit_check('qc', result={...}) 之后再 edit_accept"})
    ms = int((time.perf_counter() - p["t0"]) * 1000)
    st["accepted"] = int(st.get("accepted", 0)) + 1
    st["edits"].append({"label": p["label"], "op": p["op"], "outcome": "accepted", "t_begin": p["t"], "t_end": _txn_now(),
                        "ms": ms, "targets": list(p["targets"]), "checks": [c["kind"] for c in p["checks"]],
                        "verified": v})
    del st["edits"][:-200]
    st["pending"] = None
    st["last_action"] = {"kind": "accept", "label": p["label"], "t": _txn_now()}
    limit = _txn_revert_cap(st.get("edit_steps"))
    used = int(st.get("reverted", 0))
    return _txn_j({"ok": True, "accepted": st["accepted"], "label": p["label"], "verified": v, "checks": len(p["checks"]),
               "check_kinds": [c["kind"] for c in p["checks"]], "ms": ms, "pending": False,
               "reverts_left": max(0, limit - used), "revert_cap": limit,
               "next": "下一个循环：改了再 edit_begin；只在真看过之后才 accept"})


def t_edit_revert(why, cap=None):
    """撤销待定编辑：回滚到 edit_begin 时的对象状态。`why` 必填；免预算但有上限 + 防抖。

    上限口径见 _txn_revert_cap（默认 max(2, 已 edit_begin 的历史步数)，可用 cap= 显式覆盖）。
    防抖：若上一次动作也是 revert 且 label 相同 → 拒绝（"别在改动与撤销之间来回抖，先把量算对"）。
    边界同对象级：拓扑/UV/顶点改动回不去（拓扑变过的对象跳过并报告），那类改动要走 t_snapshot。
    """
    st = _txn_store()
    p = st.get("pending")
    if not p:
        return _txn_j({"ok": False, "error": "没有 pending 编辑可撤销 —— 先 edit_begin + 改动"})
    w = str(why).strip() if why is not None else ""
    if not w:
        return _txn_j({"ok": False, "error": "why 必填：一行写清'复核/渲染看到的哪里不对'（空字符串不接受）",
                   "want": "例如 why='iso 里榫头短了 4mm，方向对但没到底 → 重算 delta 再改一次'", "label": p["label"]})
    la = st.get("last_action") or {}
    if la.get("kind") == "revert" and str(la.get("label")) == str(p["label"]):
        return _txn_j({"ok": False, "code": "dither_guard",
                   "error": "防抖：上一次动作就是 revert(%s)，这次同 label 又撤 —— 别在改动与撤销之间来回抖，先把量算对" % p["label"],
                   "label": p["label"], "last_action": la,
                   "hint": "先 measure（量出真实偏差）再改一次；或换个 label 表示这是不同的编辑意图"})
    limit = _txn_revert_cap(st.get("edit_steps"), cap)
    used = int(st.get("reverted", 0))
    if used >= limit:
        return _txn_j({"ok": False, "code": "revert_budget_spent",
                   "error": "撤销额度用完（%d/%d）—— 若这条编辑是净改进就 edit_accept，别在改动与撤销之间来回抖" % (used, limit),
                   "label": p["label"], "reverts_left": 0, "revert_cap": limit,
                   "budget_rule": "撤销额度 = max(%d, 已 edit_begin 的历史步数)，可用 cap= 显式覆盖" % _TXN_REVERT_FLOOR})
    changed, missing, blocked = _txn_restore_objects(p["objects"])
    bpy.context.view_layer.update()
    ms = int((time.perf_counter() - p["t0"]) * 1000)
    st["reverted"] = used + 1
    st["edits"].append({"label": p["label"], "op": p["op"], "outcome": "reverted", "t_begin": p["t"], "t_end": _txn_now(),
                        "ms": ms, "targets": list(p["targets"]), "checks": [c["kind"] for c in p["checks"]],
                        "why": w, "changed_count": len(changed), "blocked": blocked})
    del st["edits"][:-200]
    st["pending"] = None
    st["last_action"] = {"kind": "revert", "label": p["label"], "t": _txn_now()}
    return _txn_j({"ok": True, "reverted": p["label"], "why": w, "changed": changed, "changed_count": len(changed),
               "missing_objects": missing, "blocked": blocked, "ms": ms, "pending": False,
               "reverts_left": max(0, limit - st["reverted"]), "revert_cap": limit,
               "amend": "这次撤销不花编辑预算：现在把量算对，再改一次（可以沿用同一个 label 之外的标签）",
               "boundary": _TXN_BOUNDARY})


def t_edit_status():
    """当前 pending（label/目标/开始时间/check 数）+ 接受/撤销计数 + 剩余撤销额度 + 边界提醒。"""
    st = _txn_store()
    steps = int(st.get("edit_steps", 0))
    used = int(st.get("reverted", 0))
    limit = _txn_revert_cap(steps)
    hist = []
    for e in (st.get("edits") or [])[-5:]:
        hist.append({"label": e.get("label"), "outcome": e.get("outcome"), "t_end": e.get("t_end"),
                     "checks": e.get("checks"), "ms": e.get("ms")})
    return _txn_j({"ok": True, "version": TXN_VERSION, "pending": _txn_pending_view(st), "has_pending": bool(st.get("pending")),
               "accepted": int(st.get("accepted", 0)), "reverted": used, "steps": steps,
               "revert_cap": limit, "reverts_left": max(0, limit - used),
               "budget_rule": "撤销额度 = max(%d, 已 edit_begin 的历史步数)（免预算但有上限）；可用 cap= 显式覆盖" % _TXN_REVERT_FLOOR,
               "dither_guard": "上一次动作若是同 label 的 revert，则本次 revert 被拒（防在改动与撤销之间来回抖）",
               "accept_gate": "edit_accept 要求 verified 非空 + 至少一条 edit_check 记录",
               "topology_warning": "编辑含拓扑改动（Boolean / 合并 / 删面 / apply_transform）时：先 t_snapshot(label) —— 对象级快照回不去拓扑，这类对象在 revert 里会被跳过并报告",
               "history": hist, "boundary": _TXN_BOUNDARY})


def t_help():
    return _txn_j({
        "version": TXN_VERSION,
        "file_level": {"snapshot": "snapshot(label=None, note='') → 存 <out_dir>/snapshots/NN_<label>.blend（copy=True，不动当前 filepath），并记下当时的 filepath",
                       "restore": "restore(label, into='auto', backup=True) → 载入快照。"
                                  "into='auto'（默认）载入后回到快照的出处文件（恢复进原文件，保存不再写进快照目录）；"
                                  "into='snapshot' 非破坏，只看一眼、一个字节都不写原文件；"
                                  "into='original' 要求必须能回写，否则 ok:false。"
                                  "backup=True 先在 restore 前留 pre_restore 快照（会话脏且要覆盖原文件时另留磁盘副本）",
                       "list": "list() → 快照 + mark 清单；**同一份存储层**也列出 blender_run(op=checkpoint) 的 dsh-checkpoints 旧档",
                       "prune": "prune(keep=5) → 只留最近 N 个快照（自动备份也算普通快照，会被 prune 掉）；只删自己的 <out_dir>/snapshots，不碰 worker 目录"},
        "store": {"layer": "core/snapshots.py（txn 与 worker.checkpoint 共用）",
                  "layout": "每个目录一个 manifest.json（append-only）+ NN_label.blend；旧 <label>.blend 与旧 index.json 只读兼容",
                  "label_rule": "同名 label 以最新一条为准（list 给全部历史），last/latest 取最后一条"},
        "object_level": {"mark": "mark(label, objects=None) → 记 transform/材质/可见性/修改器开关 + 拓扑指纹（verts/edges/polys/loops/uv_layers/topology_hash）",
                         "revert": "revert(label, strict=False) → 就地回写；拓扑指纹变过的对象跳过并在 blocked/blocked_reason 报告。strict=True 时有 blocked 就回 ok=false（ok 不再只表示命令执行成功）",
                         "marks": "marks() → 列出 mark", "drop": "drop(label) → 删掉 mark"},
        "pending_edit": {"edit_begin": "edit_begin(label, op='edit', targets=None, note='') → 挂 pending（同一时间只允许一条；已有 pending 直接拒）",
                         "edit_check": "edit_check(kind, result=None, note='') → 复核记账（kind=audit/qc/measure/render...）；accept 前至少一条",
                         "edit_accept": "edit_accept(verified) → verified 必填且非空；无 check 记录则拒；成功返回 accepted 计数",
                         "edit_revert": "edit_revert(why, cap=None) → why 必填；回滚到 begin 时状态；免预算但有上限（默认 max(2, 历史步数)）+ 同 label 连续 revert 防抖",
                         "edit_status": "edit_status() → pending（label/目标/开始时间/check 数）+ accepted/reverted + 剩余撤销额度"},
        "boundary": "对象级不含拓扑/UV/顶点改动；文件级是完整回滚但有写盘成本。"
                    "待定编辑协议：edit_begin 不做 .blend 快照 —— 拓扑类改动（Boolean/合并/删面/apply_transform）必须先 t_snapshot()",
        "usage": "K.dsh_txn_api[...]；也可用工具 blender_session(action='txn', op=...)。典型：edit_begin → 改 → edit_check('qc', {...}) → edit_accept('iso 比对：方向对、进 12mm')",
    })


def t_dispatch(op, args=None):
    """统一入口：工具侧发 {op, args}"""
    if isinstance(args, str):
        try:
            args = json.loads(args) if args.strip() else {}
        except Exception:
            args = {}
    kw = {}
    for k, v in (args or {}).items():
        if k == "args" and isinstance(v, dict):
            kw.update(v)
        else:
            kw[k] = v
    fn = t_ops().get(str(op))
    if fn is None:
        return _txn_j({"ok": False, "error": "unknown txn op", "op": op, "ops": sorted(t_ops())})
    try:
        return fn(**kw)
    except TypeError as e:
        return _txn_j({"ok": False, "error": "参数不匹配: %s" % e, "op": op, "given": sorted(kw), "sig_hint": t_help()})


def t_ops():
    return {"snapshot": t_snapshot, "restore": t_restore, "list": t_list, "prune": t_prune,
            "mark": t_mark, "revert": t_revert, "marks": t_marks, "drop": t_drop, "help": t_help,
            "edit_begin": t_edit_begin, "edit_check": t_edit_check, "edit_accept": t_edit_accept,
            "edit_revert": t_edit_revert, "edit_status": t_edit_status}


import sys as _sys
_txn_K = _sys.modules.get("dsh_rt_kernel")
def t_selftest():
    # 事务自检：mark -> 真改对象 -> revert 必须把变换还原
    import json

    def _d(x):
        return json.loads(x) if isinstance(x, str) else x

    import bpy
    import bmesh as _bm
    ev = {}
    nm = "__dsh_tx_cube"
    lb = "__dsh_selftest_mark"
    try:
        me = bpy.data.meshes.new(nm)
        ob = bpy.data.objects.new(nm, me)
        bpy.context.scene.collection.objects.link(ob)
        bm = _bm.new()
        _bm.ops.create_cube(bm, size=1.0)
        bm.to_mesh(me)
        bm.free()
        ob.location = (0.0, 0.0, 0.0)
        _d(t_mark(lb, [nm]))
        ob.location = (5.0, 5.0, 5.0)
        try:
            bpy.context.view_layer.update()
        except Exception:
            pass
        ev["changed"] = abs(bpy.data.objects[nm].location[0] - 5.0) < 1e-4
        r = _d(t_revert(lb))
        ev["revert_ok"] = isinstance(r, dict) and r.get("ok") is not False
        try:
            bpy.context.view_layer.update()
        except Exception:
            pass
        loc = bpy.data.objects[nm].location
        ev["restored"] = abs(loc[0]) < 1e-4 and abs(loc[2]) < 1e-4
        ev["marks_listable"] = isinstance(_d(t_list()), dict)
        # v5：拓扑指纹 —— 顶点数不变、面数变的三角化必须被 strict 拦下（旧实现全绿放行）
        _d(t_mark("__dsh_selftest_topo", [nm]))
        bmt = _bm.new()
        bmt.from_mesh(bpy.data.objects[nm].data)
        _bm.ops.triangulate(bmt, faces=bmt.faces[:])
        bmt.to_mesh(bpy.data.objects[nm].data)
        bmt.free()
        rt = _d(t_revert("__dsh_selftest_topo", strict=True))
        ev["topology_fingerprint_blocks"] = (isinstance(rt, dict) and rt.get("ok") is False
                                             and int(rt.get("blocked_count") or 0) >= 1
                                             and any("polys" in str(s) for s in (rt.get("blocked_reason") or [])))
        return _KIT.j({"ok": all(x is True for x in ev.values()), "evidence": ev, "loc": [round(float(q), 3) for q in loc]})
    except Exception as e:
        return _KIT.j({"ok": False, "evidence": ev, "error": "%s: %s" % (type(e).__name__, str(e)[:200])})
    finally:
        o = bpy.data.objects.get(nm)
        if o is not None:
            me2 = o.data
            bpy.data.objects.remove(o, do_unlink=True)
            if me2 is not None and me2.users == 0:
                bpy.data.meshes.remove(me2, do_unlink=True)



if _txn_K is not None:
    _txn_K.dsh_txn_api = _KIT.Api({"version": TXN_VERSION, "dispatch": _KIT.wrap_dispatch(t_dispatch, {"selftest": t_selftest}), "snapshot": t_snapshot, "restore": t_restore,
                      "list": t_list, "prune": t_prune, "mark": t_mark, "revert": t_revert,
                      "marks": t_marks, "drop": t_drop, "help": t_help,
                      "edit_begin": t_edit_begin, "edit_check": t_edit_check, "edit_accept": t_edit_accept,
                      "edit_revert": t_edit_revert, "edit_status": t_edit_status,
        "selftest": t_selftest})

# ---- v0.9.1（93-B1/B2）：API 可调用化（换成 dict 子类实例，返回已解析对象）----
# 背景：K.dsh_x_api 原来是普通 dict → 进程内 api(args) 报 TypeError: 'dict' object is not callable；
# 且 dispatch 返回 JSON 字符串，调用方还得自己 json.loads。
# 现在：api("op", {…}) 或 api({…}) → dict；api["dispatch"](op, json_str) 仍返回 str（引擎契约不变）。
# 注意：dict 是静态类型，不能对已有实例做 __class__ 赋值（实测 TypeError），所以换成一个新实例。
_DshApi = _KIT.Api  # 共享内核（尾部注册行无需改）
import sys as _sys_api
_K_api = _sys_api.modules.get("dsh_rt_kernel")
if _K_api is not None and isinstance(getattr(_K_api, "dsh_txn_api", None), dict) \
        and not isinstance(getattr(_K_api, "dsh_txn_api", None), _DshApi):
    _K_api.dsh_txn_api = _DshApi(_K_api.dsh_txn_api)
