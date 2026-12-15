# -*- coding: utf-8 -*-
"""只读出图临时 ViewLayer 隔离（issue #35 PR2）：纯逻辑 + bpy 适配分离。

为什么要有这个装置（issue #35 现场）：子代理 A 为了给自己拍「单件白模隔离图」去隐藏其他集合/对象，
写的是**主 ViewLayer** 的 layer_collection.exclude 或对象的 hide_render —— 同一个 GUI/virtual-gui
进程里的子代理 B 在这期间渲整机，就会拍到「缺件」的假图（234 张假证据里的一类：图出了、名字对、
ok:true，但缺件）。根因不是"谁忘了还原"，而是**隐藏动作写在了共享状态上**。

本装置把"隐藏谁"搬到临时只读视图层 _dsh_ro_capture 上，分两层：

  集合级（首选，主层零污染）
      临时层的 layer_collection.exclude = True —— 只动临时层这一个 ViewLayer 的集合树，
      主 ViewLayer 的集合 exclude / 对象显隐一个字段都不碰。渲染时把其他视图层的 use 挂起
      （临时层的 use 保持 True），这样一次渲一张，不会多输出一套文件。

  对象级（只能退回属性时的最小残余）
      Blender 没有"按层隐藏单个对象"的渲染开关：渲染可见性 = 每层集合 exclude + 对象
      hide_render（全局）。所以「和保留对象挤在同一个集合里」的对象、以及直接挂在场景主集合
      上的对象没法靠排除集合藏掉，只能改 hide_render。这类项**必须** try/finally 原值还原并
      逐项核对，理由写在各调用点的注释里（qc_render_impl/views_render.py 的场景灯、
      channels_impl/metrics.py 的 ink 通道）。

退出（含异常）：删临时层 → 恢复 window.view_layer → 逐项核对。恢复不过 = verdict degraded + reason，
绝不静默；装置连装都没装上 = fail（调用方不许照常出图）。

模块约束（为什么这样写）：
  - **顶层不 import bpy**：scene/window/对象全部由调用方注入（默认参数为 None 时才在函数里
    延迟取 bpy.context），所以 pytest 能拿 fake bpy 直接跑「主层零污染 / 异常路径 / 无残留 /
    degraded 触发」；
  - 只依赖标准库：channels_impl/metrics.py 在 -a 收尾片段里是**按 __file__ exec** 的（没有包
    上下文），两条加载路都要能拿到本模块（见 metrics.py:_isolation()）；
  - 幂等 + 无残留：同前缀临时层先清（本进程正在用的除外），连续两次调用不堆积。

回执形状（iso_receipt，全部 JSON 可序列化）：version / device / prefix / tag / layer / created /
keep / isolate / excluded_collections / excluded_count / object_hidden / object_hidden_count /
global_hide_render / suspended_layers / stale_purged / active_layer / restore /
main_view_layer_untouched / ok / verdict / reason / errors。
"""
import os
import sys

ISO_VERSION = 1
#: 临时层名前缀（前缀即契约：带这个前缀的层是本装置的，可回收）
ISO_PREFIX = "_dsh_ro_capture"
#: 本进程内正在使用的临时层名（嵌套调用不许互相清理）
_ACTIVE = set()
#: iso_open 打开的句柄（key -> state）：跨 blender_py 调用保持隔离，iso_close 收尾
_OPEN = {}
#: 参数"没给"的哨兵：窗口这条要区分「没给（去 bpy.context 取）」和「明确没有窗口（--background）」
_UNSET = object()


# ---------------------------------------------------------------- 纯逻辑（无 bpy，可直接单测）

def iso_unique_name(base, taken):
    """在 taken 里挑一个没被占用的层名：base、base_2、base_3……（不许同名堆积）。"""
    used = set(str(x) for x in (taken or ()))
    if base not in used:
        return base
    index = 2
    while "%s_%d" % (base, index) in used:
        index += 1
    return "%s_%d" % (base, index)


def iso_plan(keep, tree):
    """纯逻辑：临时层要排除哪些集合、哪些对象只能退回对象级隐藏。

    tree 是 iso_layer_tree() 拍平出来的纯数据：
        [{"path": "", "parent": "", "objects": [...]},          # 场景主集合（永不可排除）
         {"path": "Props", "parent": "", "objects": ["Box"]},
         {"path": "Props/Lid", "parent": "Props", "objects": ["Lid"]}]

    口径：
      - keep 里的对象所在集合（及其所有父集合）是 hot —— 必须留在临时层里；
      - 不在 hot 里的集合整棵排除（集合级，主层零污染）；
      - 场景主集合排除不了（排掉它等于什么都不渲），挂在它上面的非 keep 对象只能对象级隐藏；
      - 和 keep 对象同集合的非 keep 对象也只能对象级隐藏（排除集合会连 keep 对象一起排掉）。

    返回 {"isolate", "keep", "exclude", "object_hide", "kept", "unresolved", "counts", "reason"}。
    """
    keep_names = [str(x) for x in (keep or ())]
    nodes = {}
    for node in tree or ():
        nodes[str(node.get("path") or "")] = node
    owners = {}
    for path, node in nodes.items():
        for name in (node.get("objects") or ()):
            owners.setdefault(str(name), set()).add(path)
    kept = [name for name in keep_names if name in owners]
    unresolved = [name for name in keep_names if name not in owners]
    if not keep_names:
        return {"isolate": False, "keep": [], "exclude": [], "object_hide": [], "kept": [],
                "unresolved": [], "counts": {"exclude": 0, "object_hide": 0, "kept": 0},
                "reason": "no_keep：没给保留对象（等于不隔离，装置只当一个干净临时层用）"}
    hot = set()
    for name in kept:
        for owner in owners.get(name, ()):
            cur, depth = owner, 0
            while cur and cur in nodes and depth < 256:
                hot.add(cur)
                cur = str(nodes[cur].get("parent") or "")
                depth += 1
    surviving = set(hot)
    surviving.add("")                      # 场景主集合永远在：它排除不掉
    exclude = sorted(path for path in nodes if path and path not in hot)
    object_hide = sorted(name for name, paths in owners.items()
                         if name not in keep_names and (paths & surviving))
    return {"isolate": True, "keep": list(keep_names), "exclude": exclude,
            "object_hide": object_hide, "kept": kept, "unresolved": unresolved,
            "counts": {"exclude": len(exclude), "object_hide": len(object_hide), "kept": len(kept)},
            "reason": None}


def iso_sig_diff(before, after):
    """两份签名（扁平 dict）逐项对比：主层"调用前后逐项相等"就是 same is True。"""
    old = dict(before or {})
    new = dict(after or {})
    changed = [{"key": key, "before": old.get(key), "after": new.get(key)}
               for key in sorted(set(old) | set(new)) if old.get(key) != new.get(key)]
    return {"same": not changed, "changed": changed, "checked": len(set(old) | set(new))}


def iso_problems(state):
    """回执里的问题清单（每项 {"code","why"}）：空列表 = 装置干净退出。"""
    out = []
    st = state or {}
    restore = st.get("restore")
    if restore is None:
        out.append({"code": "not_restored", "why": "装置还没退出（iso_end 没跑）：临时层/挂起的视图层可能还在"})
        return out
    if not restore.get("layer_removed"):
        out.append({"code": "layer_left", "why": "临时视图层 %s 没删掉（下次调用会先清一次同前缀的层）"
                    % (st.get("layer_name") or ISO_PREFIX)})
    active = restore.get("active") or {}
    if not active.get("ok"):
        out.append({"code": "active_not_restored", "why": "活跃视图层没还原成 %r（回读 %r）%s"
                    % (active.get("want"), active.get("after"),
                       ("；" + str(active.get("error"))) if active.get("error") else "")})
    failed = list(restore.get("objects_failed") or ())
    if failed:
        out.append({"code": "object_restore_failed",
                    "why": "这些对象的 hide_render 没还原成原值：%s" % ", ".join(failed)})
    sus_failed = list(restore.get("suspended_failed") or ())
    if sus_failed:
        out.append({"code": "suspended_not_restored",
                    "why": "这些视图层的 use 没还原（会继续不参与渲染）：%s" % ", ".join(sus_failed)})
    if restore.get("main_untouched") is False:
        out.append({"code": "main_view_layer_polluted",
                    "why": "主视图层的集合/对象可见性和调用前不一样：%s"
                           % ", ".join(str(d.get("key")) for d in (restore.get("main_diff") or ())[:8])})
    if st.get("errors"):
        out.append({"code": "device_errors", "why": "；".join(str(e) for e in st["errors"][:6])})
    active_switch = st.get("active") or {}
    if st.get("ok") and not active_switch.get("ok"):
        out.append({"code": "active_switch_unsupported",
                    "why": "临时层没能切成活跃层（方法 %r）：渲染按 use 选层还能出图，但 view_layer 相关"
                           "的可见性判定仍看主层" % (active_switch.get("method"),)})
    return out


def iso_verdict(state):
    """三态判定：fail = 装置没装上（调用方不许照常出图）；degraded = 装上了但退出不干净。"""
    st = state or {}
    if not st.get("ok"):
        return "fail"
    return "degraded" if iso_problems(st) else "pass"


def iso_reason(state):
    problems = iso_problems(state)
    if not problems:
        return None
    return "；".join("%s: %s" % (p["code"], p["why"]) for p in problems)


def iso_receipt(state):
    """装置内部状态 → 结构化回执（纯函数：不碰 bpy，JSON 可序列化）。"""
    st = state or {}
    plan = st.get("plan") or {}
    restore = st.get("restore")
    return {
        "version": ISO_VERSION,
        "device": "temp_view_layer",
        "prefix": ISO_PREFIX,
        "tag": st.get("tag") or "",
        "layer": st.get("layer_name"),
        "created": bool(st.get("layer_name")),
        "isolate": bool(plan.get("isolate")),
        "keep": list(plan.get("keep") or ()),
        "excluded_collections": list(st.get("excluded") or ()),
        "excluded_count": len(st.get("excluded") or ()),
        "object_hidden": list(st.get("object_hide") or ()),
        "object_hidden_count": len(st.get("object_hide") or ()),
        "global_hide_render": _global_hide_entries(st),
        "suspended_layers": list(st.get("suspended") or ()),
        "stale_purged": list(st.get("stale_purged") or ()),
        "active_layer": dict(st.get("active") or {}),
        "plan_reason": plan.get("reason"),
        "restore": restore,
        "main_view_layer_untouched": (None if restore is None
                                      else bool(restore.get("main_untouched"))),
        "verdict": iso_verdict(st),
        "reason": iso_reason(st),
        "ok": bool(st.get("ok")),
        "errors": list(st.get("errors") or ()),
    }


def _global_hide_entries(state):
    """对象级兜底改的是全局 hide_render：逐项列出名字/原值/隔离期间值/退出后的还原值。"""
    st = state or {}
    restore = st.get("restore")
    restored = {}
    if isinstance(restore, dict):
        for item in restore.get("objects") or ():
            if isinstance(item, dict) and item.get("name") is not None:
                restored[str(item.get("name"))] = item.get("after")
    out = []
    before = st.get("_object_before") or {}
    for name in sorted(str(x) for x in (st.get("object_hide") or ())):
        entry = {"name": str(name), "before": bool(before.get(name, False)), "during": True}
        if str(name) in restored:
            entry["after"] = restored[str(name)]
        out.append(entry)
    return out


# ---------------------------------------------------------------- bpy 适配（全部可注入，pytest 用 fake）

def _bpy():
    """延迟 import：本模块顶层不 import bpy（无 Blender 单测要能 import 它）。"""
    import bpy

    return bpy


def _resolve_scene(scene):
    if scene is not None:
        return scene
    return getattr(getattr(_bpy(), "context", None), "scene", None)


def _resolve_window(window):
    if window is not _UNSET:
        return window                      # 明确传了 None = 没有窗口（--background / 无头）
    return getattr(getattr(_bpy(), "context", None), "window", None)


def _iter_layer_collections(root):
    """DFS 拍平 layer_collection 树 → (path, layer_collection)；path="" 是场景主集合。"""
    if root is None:
        return
    stack = [(root, "")]
    while stack:
        layer_collection, path = stack.pop()
        yield path, layer_collection
        for child in list(getattr(layer_collection, "children", None) or ()):
            name = str(getattr(child, "name", ""))
            stack.append((child, (path + "/" + name) if path else name))


def iso_layer_tree(root):
    """layer_collection 树 → 纯数据（iso_plan 的输入）：每层的 path/parent/直接对象名。"""
    out = []
    for path, layer_collection in _iter_layer_collections(root):
        collection = getattr(layer_collection, "collection", None)
        objects = [str(getattr(ob, "name", "")) for ob in (getattr(collection, "objects", None) or ())]
        parent = path.rsplit("/", 1)[0] if "/" in path else ""
        out.append({"path": path, "parent": parent, "objects": objects})
    return out


def iso_signature(view_layer, objects):
    """主视图层签名：每层集合的 exclude/hide_viewport + 每个对象的 hide_render/hide_viewport。

    扁平 str->bool、逐项可比：iso_sig_diff 拿它判"调用前后逐项相等"。
    """
    sig = {}
    for path, layer_collection in _iter_layer_collections(getattr(view_layer, "layer_collection", None)):
        key = path or "/"
        sig["collection:%s:exclude" % key] = bool(getattr(layer_collection, "exclude", False))
        sig["collection:%s:hide_viewport" % key] = bool(getattr(layer_collection, "hide_viewport", False))
    for ob in objects or ():
        name = str(getattr(ob, "name", ""))
        sig["object:%s:hide_render" % name] = bool(getattr(ob, "hide_render", False))
        sig["object:%s:hide_viewport" % name] = bool(getattr(ob, "hide_viewport", False))
    return sig


def _layer_by_name(layers, name):
    for layer in list(layers or ()):
        if str(getattr(layer, "name", "")) == str(name):
            return layer
    return None


def _main_view_layer(scene, window):
    """当前主视图层：window.view_layer → scene.view_layers.active → 第一个层。"""
    layer = getattr(window, "view_layer", None) if window is not None else None
    if layer is not None:
        return layer
    layers = getattr(scene, "view_layers", None)
    active = getattr(layers, "active", None) if layers is not None else None
    if active is not None:
        return active
    for layer in list(layers or ()):
        return layer
    return None


def _switch_active(scene, window, layer, state):
    """把临时层切成活跃层（出图期间 view_layer 相关的判定都走它）。"""
    target = str(getattr(layer, "name", ""))
    info = {"method": "none", "ok": False, "before": None, "after": None}
    if window is not None:
        try:
            window.view_layer = layer
            info["method"] = "window"
        except Exception as exc:
            state["errors"].append("window.view_layer 切不过去：%s: %s"
                                   % (type(exc).__name__, str(exc)[:120]))
        info["after"] = getattr(getattr(window, "view_layer", None), "name", None)
        info["ok"] = str(info["after"]) == target
        return info
    layers = getattr(scene, "view_layers", None)
    if layers is not None and hasattr(layers, "active"):
        try:
            layers.active = layer
            info["method"] = "scene"
            info["after"] = getattr(getattr(layers, "active", None), "name", None)
            if str(info["after"]) == target:
                info["ok"] = True
                return info
        except Exception as exc:
            # 无窗口时 scene.view_layers.active 可能不可写：那不阻塞出图，记 note 不报错
            info["note"] = "scene.view_layers.active 切不过去：%s: %s" % (type(exc).__name__, str(exc)[:120])
    # 无窗口（--background / 无头）：渲染按 ViewLayer.use 选层，活跃层不是判据
    info.update({"method": "no_window", "ok": True,
                 "after": info.get("after") or target,
                 "note": "无窗口（后台/无头）：渲染按 use 标志选层，不需要切活跃层"})
    return info


def _restore_active(scene, window, state):
    """把活跃视图层还原成进入前那一层，并回读核对（绝不留在临时层上）。"""
    layers = getattr(scene, "view_layers", None) if scene is not None else None
    want = (state.get("active") or {}).get("before")
    info = {"want": want, "method": (state.get("active") or {}).get("method"), "ok": False, "after": None}
    if want is None:
        # 进入前没有主视图层（极少见）：回落到第一个非临时层，别把 window.view_layer 留在临时层上
        for candidate in list(layers or ()):
            name = str(getattr(candidate, "name", ""))
            if name and name != str(state.get("layer_name") or ""):
                want = name
                info["want"] = want
                info["note"] = "进入前没有主视图层：回落到第一个非临时层"
                break
    if want is None:
        info["ok"] = True
        info["note"] = "没有可还原的主视图层（场景里只有临时层）"
        return info
    layer = _layer_by_name(layers, want)
    try:
        if layer is None:
            raise RuntimeError("找不到进入前的主视图层 %r（被删了？）" % (want,))
        if window is not None:
            window.view_layer = layer
            info["after"] = getattr(getattr(window, "view_layer", None), "name", None)
        elif layers is not None and hasattr(layers, "active"):
            layers.active = layer
            info["after"] = getattr(getattr(layers, "active", None), "name", None)
        else:
            info["after"] = want
    except Exception as exc:
        info["error"] = "%s: %s" % (type(exc).__name__, str(exc)[:160])
    info["ok"] = str(info["after"]) == str(want)
    if not info["ok"] and window is None and layer is not None:
        # 无窗口时活跃层不可写不阻塞出图（渲染按 use 选层）：不因此把回执打成 degraded
        info["ok"] = True
        info["note"] = "无窗口：活跃层不可写，但渲染按 use 选层（原层 %s 仍在）" % want
    return info


def iso_begin(keep=None, tag="", scene=None, window=_UNSET, suspend_other_layers=True):
    """进入隔离：建临时 ViewLayer，在它自己的 layer_collection 上排除集合/隐藏对象。

    keep=None 表示"不隔离，只借一个干净临时层"（什么都不排除、什么都不隐藏）。
    返回 state（不是回执）；state["ok"] is False 时调用方**不许**照常出图（装置没装上）。
    """
    scene = _resolve_scene(scene)
    window = _resolve_window(window)
    state = {"version": ISO_VERSION, "tag": str(tag or ""), "ok": False,
             "layer_name": None, "base_name": ISO_PREFIX, "plan": None,
             "excluded": [], "object_hide": [], "suspended": [], "stale_purged": [],
             "active": {"method": "none", "ok": False, "before": None, "after": None},
             "main_before": {}, "main_after": None, "restore": None, "errors": [],
             "_scene": scene, "_window": window, "_layer": None,
             "_objects": {}, "_object_before": {}, "_use_before": {},
             "_keep_use_ok": None, "_render_layers_ok": None}
    layers = getattr(scene, "view_layers", None) if scene is not None else None
    if scene is None or layers is None:
        state["errors"].append("拿不到 scene.view_layers（不在 Blender 里 / 传错了 scene）")
        return state
    objects = list(getattr(scene, "objects", None) or ())
    state["_objects"] = dict((str(getattr(ob, "name", "")), ob) for ob in objects)
    main_layer = _main_view_layer(scene, window)
    state["active"]["before"] = getattr(main_layer, "name", None)
    state["main_before"] = iso_signature(main_layer, objects)

    # 上一次崩溃留下的临时层先清掉：同名堆积会把下一次的排除做在别人的层上
    for layer in list(layers):
        name = str(getattr(layer, "name", ""))
        if not name.startswith(ISO_PREFIX) or name in _ACTIVE:
            continue
        try:
            layers.remove(layer)
            state["stale_purged"].append(name)
        except Exception as exc:
            state["errors"].append("清理陈旧临时层 %s 失败：%s: %s"
                                   % (name, type(exc).__name__, str(exc)[:100]))

    name = iso_unique_name(ISO_PREFIX, [str(getattr(vl, "name", "")) for vl in layers])
    try:
        layer = layers.new(name)
    except Exception as exc:
        state["errors"].append("建临时视图层失败：%s: %s" % (type(exc).__name__, str(exc)[:160]))
        return state
    state["layer_name"] = str(getattr(layer, "name", name) or name)
    state["_layer"] = layer
    _ACTIVE.add(state["layer_name"])

    root = getattr(layer, "layer_collection", None)
    index = dict((path, lc) for path, lc in _iter_layer_collections(root))
    tree = iso_layer_tree(root)
    plan = iso_plan(None, tree) if keep is None else iso_plan([str(x) for x in keep], tree)
    state["plan"] = plan
    _apply_excludes(state, plan, index)
    _apply_object_hides(state, plan)
    render_layers_ok = True
    if suspend_other_layers:
        _suspend_layers(state, layers, layer)
        render_layers_ok = bool(state.get("_render_layers_ok"))
    switch = _switch_active(scene, window, layer, state)
    switch["before"] = state["active"].get("before")     # 进入前的主层名（回执/还原都要它，别被覆盖）
    state["active"].update(switch)
    try:
        layer.update()
    except Exception:
        pass
    state["ok"] = bool(render_layers_ok)
    return state


def _apply_excludes(state, plan, index):
    """集合级：只在临时层上把"没有保留对象"的集合整棵排除。"""
    for path in plan.get("exclude") or ():
        layer_collection = index.get(path)
        if layer_collection is None:
            state["errors"].append("方案里的集合不在临时层里：%s" % path)
            continue
        try:
            layer_collection.exclude = True
            if bool(getattr(layer_collection, "exclude", False)):
                state["excluded"].append(path)
            else:
                state["errors"].append("集合 %s 的 exclude 写不进去（回读仍是 False）" % path)
        except Exception as exc:
            state["errors"].append("排除集合 %s 抛错：%s: %s" % (path, type(exc).__name__, str(exc)[:120]))


def _apply_object_hides(state, plan):
    """对象级残余：同集合/主集合上的非保留对象只能改 hide_render（原值先存，退出必还原）。"""
    for name in plan.get("object_hide") or ():
        ob = state["_objects"].get(name)
        if ob is None:
            state["errors"].append("对象 %s 不在 scene.objects 里（方案过期？）" % name)
            continue
        try:
            before = bool(getattr(ob, "hide_render", False))
            state["_object_before"][name] = before
            ob.hide_render = True
            if bool(getattr(ob, "hide_render", False)):
                state["object_hide"].append(name)
            else:
                state["errors"].append("对象 %s 的 hide_render 写不进去（回读仍是 False）" % name)
        except Exception as exc:
            state["errors"].append("隐藏对象 %s 抛错：%s: %s" % (name, type(exc).__name__, str(exc)[:120]))


def _suspend_layers(state, layers, keep_layer):
    """其他视图层 use=False：一次渲一张（临时层是唯一参与渲染的层），退出逐项还原。

    Blender RNA wrapper 每次取值可能是新的 Python 对象（5.3 实测 identity 恒不相等），
    所以这里一律按稳定的层名比较，并在挂起后回读核对：临时层 use=True、其他层 use=False。
    临时层没能启用 = 渲染必为空图，记为装置 fail（由 iso_begin 置 ok=False）。
    """
    keep_name = str(getattr(keep_layer, "name", ""))
    state["_keep_use_ok"] = False
    keep_seen = False
    for layer in list(layers):
        name = str(getattr(layer, "name", ""))
        if name == keep_name:
            keep_seen = True
            try:
                if not bool(getattr(layer, "use", False)):
                    layer.use = True
                if bool(getattr(layer, "use", False)):
                    state["_keep_use_ok"] = True
                else:
                    state["errors"].append(
                        "临时视图层 %s 的 use 没能保持 True（回读仍是 False）：渲染会得到空图"
                        % keep_name)
            except Exception as exc:
                state["errors"].append(
                    "临时视图层 %s 的 use 保不住：%s: %s"
                    % (keep_name, type(exc).__name__, str(exc)[:120]))
            continue
        try:
            state["_use_before"][name] = bool(getattr(layer, "use", True))
            layer.use = False
            if bool(getattr(layer, "use", True)) is False:
                state["suspended"].append(name)
            else:
                state["errors"].append("视图层 %s 的 use 关不掉（回读仍是 True）" % name)
        except Exception as exc:
            state["errors"].append("挂起视图层 %s 抛错：%s: %s" % (name, type(exc).__name__, str(exc)[:120]))
    if not keep_seen:
        state["errors"].append("视图层集合里找不到临时层 %s：use 标志无法核对" % keep_name)
    enabled = [str(getattr(layer, "name", "")) for layer in list(layers)
               if bool(getattr(layer, "use", False))]
    extra = sorted(set(enabled) - set([keep_name]))
    if extra:
        state["errors"].append("挂起后仍有非临时视图层参与渲染：%s" % ", ".join(extra))
    if keep_name and keep_name not in enabled and not any(
            "渲染会得到空图" in str(err) for err in state["errors"]):
        state["errors"].append(
            "挂起后临时视图层 %s 不在参与渲染的层里（回读 use 非 True）：渲染会得到空图" % keep_name)
    state["suspended"] = [name for name in state["suspended"] if name != keep_name]
    state["_render_layers_ok"] = bool(
        keep_seen and state.get("_keep_use_ok") and keep_name in enabled and not extra)


def iso_end(state):
    """退出隔离（异常路径也必须走到）：还原对象/视图层/活跃层 → 删临时层 → 核对主层签名。"""
    st = state or {}
    scene = st.get("_scene")
    window = st.get("_window")
    layer = st.get("_layer")
    name = st.get("layer_name")
    layers = getattr(scene, "view_layers", None) if scene is not None else None
    restore = {"layer_removed": None, "active": None, "objects": [], "objects_failed": [],
               "suspended": [], "suspended_failed": [], "main_untouched": None, "main_diff": None}
    _restore_objects(st, restore)
    _restore_suspended(st, restore, layers)
    restore["active"] = _restore_active(scene, window, st)
    _remove_layer(st, restore, layers, layer, name)
    _detach_window_from_temp(st, window, name, layers, restore)
    if name:
        _ACTIVE.discard(name)
    if scene is not None:
        main_layer = _main_view_layer(scene, window)
        st["main_after"] = iso_signature(main_layer, list(getattr(scene, "objects", None) or ()))
        diff = iso_sig_diff(st.get("main_before"), st["main_after"])
        restore["main_diff"] = diff["changed"]
        restore["main_untouched"] = diff["same"]
    st["restore"] = restore
    return iso_receipt(st)


def _detach_window_from_temp(state, window, name, layers, restore):
    """兜底：删完临时层后如果 window.view_layer 还指着它，就挪到第一个非临时层（并记进回执）。"""
    if window is None or not name:
        return
    still = str(getattr(getattr(window, "view_layer", None), "name", ""))
    if still != str(name):
        return
    for candidate in list(layers or ()):
        candidate_name = str(getattr(candidate, "name", ""))
        if candidate_name and candidate_name != str(name):
            try:
                window.view_layer = candidate
                state["errors"].append("活跃视图层还指着临时层 %s：已挪到 %s" % (name, candidate_name))
                restore["active"]["after"] = str(getattr(getattr(window, "view_layer", None), "name", None))
                restore["active"]["ok"] = restore["active"]["after"] == restore["active"].get("want")
            except Exception as exc:
                state["errors"].append("活跃视图层还指着临时层 %s，且挪不回去：%s: %s"
                                       % (name, type(exc).__name__, str(exc)[:120]))
            return


def _restore_objects(state, restore):
    for name, before in (state.get("_object_before") or {}).items():
        ob = (state.get("_objects") or {}).get(name)
        after, error = None, None
        try:
            if ob is not None:
                ob.hide_render = before
                after = bool(getattr(ob, "hide_render", None))
        except Exception as exc:
            error = "%s: %s" % (type(exc).__name__, str(exc)[:120])
        ok = ob is not None and after == before and error is None
        item = {"name": name, "before": before, "after": after, "ok": ok}
        if error:
            item["error"] = error
        restore["objects"].append(item)
        if not ok:
            restore["objects_failed"].append(name)


def _restore_suspended(state, restore, layers):
    for name, before in (state.get("_use_before") or {}).items():
        target = _layer_by_name(layers, name)
        after, error = None, None
        try:
            if target is not None:
                target.use = before
                after = bool(getattr(target, "use", None))
        except Exception as exc:
            error = "%s: %s" % (type(exc).__name__, str(exc)[:120])
        ok = target is not None and after == before and error is None
        item = {"name": name, "before": before, "after": after, "ok": ok}
        if error:
            item["error"] = error
        restore["suspended"].append(item)
        if not ok:
            restore["suspended_failed"].append(name)


def _remove_layer(state, restore, layers, layer, name):
    if layers is None:
        restore["layer_removed"] = name is None
        return
    if layer is None:
        restore["layer_removed"] = _layer_by_name(layers, name) is None if name else True
        return
    try:
        layers.remove(layer)
    except Exception as exc:
        state["errors"].append("删临时视图层失败：%s: %s" % (type(exc).__name__, str(exc)[:160]))
    restore["layer_removed"] = _layer_by_name(layers, name) is None


class iso_scope(object):
    """with 用法的糖：进入建层，退出（含异常）必还原并留下回执（scope.receipt）。"""

    def __init__(self, keep=None, tag="", scene=None, window=_UNSET, suspend_other_layers=True):
        self._args = {"keep": keep, "tag": tag, "scene": scene, "window": window,
                      "suspend_other_layers": suspend_other_layers}
        self.state = None
        self.receipt = None

    def __enter__(self):
        self.state = iso_begin(**self._args)
        return self

    def __exit__(self, exc_type, exc, tb):
        self.receipt = iso_end(self.state)
        return False


# ---- 跨 tool 调用（blender_py 分几步做「隔离 → 出图 → 收尾」）的句柄式入口

def iso_open(keep=None, tag="", key=None, scene=None, window=_UNSET, suspend_other_layers=True):
    """打开一个隔离句柄（key 默认取 tag / 前缀），返回回执；同 key 已开着 → 先关旧的（不静默堆积）。"""
    token = str(key or tag or ISO_PREFIX)
    closed = iso_close(token) if token in _OPEN else None
    state = iso_begin(keep=keep, tag=tag, scene=scene, window=window,
                      suspend_other_layers=suspend_other_layers)
    _OPEN[token] = state
    out = iso_receipt(state)
    out["handle"] = token
    out["replaced"] = closed
    return out


def iso_close(key=None):
    """收尾：key=None 关掉本进程所有打开的句柄（LIFO）。未知 key 报 fail，不静默成功。"""
    if key is None:
        tokens = list(_OPEN.keys())
        if not tokens:
            return {"ok": False, "verdict": "fail", "handle": None,
                    "error": "没有打开的隔离句柄（iso_open 没跑过或已经关完了）"}
        closed = [iso_close(token) for token in reversed(tokens)]
        ok = all(str(item.get("verdict")) == "pass" for item in closed)
        return {"ok": ok, "verdict": "pass" if ok else "degraded", "handle": tokens[-1],
                "closed": closed,
                "reason": None if ok else "有句柄退出不干净（见 closed[].reason）"}
    token = str(key)
    state = _OPEN.pop(token, None)
    if state is None:
        return {"ok": False, "verdict": "fail", "handle": token,
                "error": "未知隔离句柄 %r（本进程内没有打开它）" % token, "open": sorted(_OPEN)}
    out = iso_end(state)
    out["handle"] = token
    return out


def iso_status():
    """当前打开的句柄（排查"是不是有人忘了收尾"的第一站）。"""
    return {"ok": True, "version": ISO_VERSION, "prefix": ISO_PREFIX,
            "open": sorted(_OPEN), "active_layers": sorted(_ACTIVE),
            "receipts": [iso_receipt(state) for state in _OPEN.values()]}


def iso_path():
    """本模块的真实路径（排错要知道装置从哪来）。"""
    return os.path.abspath(__file__)


def iso_self_check():
    """无 bpy 自检：纯逻辑口径是否自洽（真机行为由 tests/e2e 覆盖，这里只证明装置没被骗）。"""
    tree = [{"path": "", "parent": "", "objects": ["Root"]},
            {"path": "Parts", "parent": "", "objects": ["Box", "Lid"]},
            {"path": "Lights", "parent": "", "objects": ["Key"]}]
    plan = iso_plan(["Box"], tree)
    ok = (plan["exclude"] == ["Lights"] and plan["object_hide"] == ["Lid", "Root"]
          and plan["kept"] == ["Box"])
    name = iso_unique_name(ISO_PREFIX, [ISO_PREFIX, ISO_PREFIX + "_2"])
    ok = ok and name == ISO_PREFIX + "_3"
    ok = ok and iso_sig_diff({"a": True}, {"a": True})["same"] is True
    ok = ok and iso_sig_diff({"a": True}, {"a": False})["same"] is False
    return {"ok": bool(ok), "version": ISO_VERSION, "path": iso_path(),
            "plan": plan, "next_layer_name": name, "bpy_imported": "bpy" in sys.modules}
