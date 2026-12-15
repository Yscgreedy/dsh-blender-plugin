# -*- coding: utf-8 -*-
"""只读高对比检视预设（issue #17 PR3）的共享纯逻辑：快照 → 应用 → 还原 → 回读校验。

为什么不直接散落在 GUI/worker 两处：预设改了哪些属性、怎么比较颜色元组、还原失败时
如何判定，必须是同一套口径；否则同一个 preset 在两条通道上会给出不同的回执。
本模块不 import bpy：调用方传入 duck-typed 的 shading / overlay 对象。
"""

PRESET_NAME = "inspection"

_SHADING = {
    "type": "SOLID",
    "light": "STUDIO",
    "color_type": "SINGLE",
    "single_color": (0.82, 0.82, 0.82),
    "show_cavity": True,
    "cavity_type": "BOTH",
    "show_shadows": False,
    "show_object_outline": True,
    "object_outline_color": (0.05, 0.05, 0.05),
    "show_specular_highlight": False,
}

_TABLES = {
    "viewport": {
        "shading": _SHADING,
        "overlay": {"show_overlays": True, "show_wireframes": True},
    },
    "scene": {"shading": _SHADING},
}


def normalize_preset(value):
    if value is None:
        return None
    name = str(value).strip().lower()
    if not name:
        return None
    if name != PRESET_NAME:
        raise ValueError("preset 只接受 %s，收到 %r" % (PRESET_NAME, value))
    return name


def preset_table(preset, scope="viewport"):
    """预设名 + 作用域 → {group: {attr: value}}（每次返回副本，调用方不能改到常量）。"""
    name = normalize_preset(preset)
    if name is None:
        raise ValueError("preset 不能为空")
    if scope not in _TABLES:
        raise ValueError("未知 preset scope: %r" % (scope,))
    return {group: dict(attrs) for group, attrs in _TABLES[scope].items()}


def _copy(value):
    if isinstance(value, (list, tuple)):
        return tuple(_copy(v) for v in value)
    return value


def _same(a, b):
    if isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(float(a) - float(b)) <= 1e-6
    return a == b


def _brief(value):
    if isinstance(value, (list, tuple)):
        return [_brief(v) for v in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)[:120]


def begin_preset(preset, scope, targets):
    """在改动前快照 table 里每个存在属性的原值；不存在的属性记入 skipped，不假装校验过。"""
    name = normalize_preset(preset)
    table = preset_table(name, scope)
    state = {"name": name, "scope": scope, "table": table, "values": {},
             "attrs": {}, "skipped": []}
    targets = targets or {}
    for group, attrs in table.items():
        obj = targets.get(group)
        vals, names = {}, []
        for attr in attrs:
            if obj is None or not hasattr(obj, attr):
                state["skipped"].append(group + "." + attr)
                continue
            vals[attr] = _copy(getattr(obj, attr))
            names.append(attr)
        if names:
            state["values"][group] = vals
            state["attrs"][group] = names
    return state


def apply_preset(state, targets):
    """按 table 写入；单个属性失败记入 errors 并继续，不静默跳过。"""
    applied, errors = [], []
    targets = targets or {}
    for group, attrs in state["table"].items():
        obj = targets.get(group)
        for attr in state["attrs"].get(group, []):
            if attr not in attrs:
                continue
            try:
                setattr(obj, attr, _copy(attrs[attr]))
                applied.append(group + "." + attr)
            except Exception as e:
                errors.append({"attr": group + "." + attr,
                               "error": "%s: %s" % (type(e).__name__, e)})
    return {"applied": applied, "errors": errors}


def restore_preset(state, targets):
    """把快照原值逐项写回；单个属性失败记入 errors（随后 verify 会给出回读差异）。"""
    restored, errors = [], []
    targets = targets or {}
    for group, vals in state["values"].items():
        obj = targets.get(group)
        for attr, value in vals.items():
            try:
                setattr(obj, attr, _copy(value))
                restored.append(group + "." + attr)
            except Exception as e:
                errors.append({"attr": group + "." + attr,
                               "error": "%s: %s" % (type(e).__name__, e)})
    return {"restored": restored, "errors": errors}


def verify_preset(state, targets):
    """回读每个快照属性并与原值对拍；checked=0 也判失败（什么都没校验不算还原）。"""
    checked, mismatches = 0, []
    targets = targets or {}
    for group, vals in state["values"].items():
        obj = targets.get(group)
        for attr, expected in vals.items():
            checked += 1
            attr_name = group + "." + attr
            try:
                got = _copy(getattr(obj, attr))
            except Exception as e:
                mismatches.append({"attr": attr_name, "expected": _brief(expected),
                                   "got": "<%s: %s>" % (type(e).__name__, e)})
                continue
            if not _same(expected, got):
                mismatches.append({"attr": attr_name, "expected": _brief(expected),
                                   "got": _brief(got)})
    return {"ok": checked > 0 and not mismatches, "checked": checked, "mismatches": mismatches}


def preset_report(state, apply_result, restore_result, verify_result):
    """合并成回执里的 preset 块；任何 apply/restore/verify 失败都 ok=False。"""
    apply_errors = list((apply_result or {}).get("errors") or [])
    restore_errors = list((restore_result or {}).get("errors") or [])
    verified = verify_result or {"ok": False, "checked": 0, "mismatches": []}
    ok = not apply_errors and not restore_errors and bool(verified.get("ok"))
    return {
        "name": state.get("name"),
        "scope": state.get("scope"),
        "ok": ok,
        "applied": list((apply_result or {}).get("applied") or []),
        "apply_errors": apply_errors,
        "restore_errors": restore_errors,
        "restored": verified,
        "checked": verified.get("checked", 0),
        "mismatches": verified.get("mismatches") or [],
        "skipped": list(state.get("skipped") or []),
    }


__all__ = [
    "PRESET_NAME", "normalize_preset", "preset_table", "begin_preset",
    "apply_preset", "restore_preset", "verify_preset", "preset_report",
]
