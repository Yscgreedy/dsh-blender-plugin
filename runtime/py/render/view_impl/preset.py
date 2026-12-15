# -*- coding: utf-8 -*-
"""GUI view_impl 的检视预设编排：复用 runtime/py/_shared/see_preset.py 的快照/还原/校验。"""
import importlib


def _mod():
    for name in ("runtime.py._shared.see_preset", "_shared.see_preset"):
        try:
            return importlib.import_module(name)
        except ImportError:
            continue
    raise ImportError("see_preset 共享模块缺失（runtime/py/_shared/see_preset.py）")


def start_preset(preset, scope, targets):
    """快照 → 应用；state 留在会话里供 finally 还原/校验。"""
    mod = _mod()
    state = mod.begin_preset(preset, scope, targets)
    applied = mod.apply_preset(state, targets)
    return {"mod": mod, "state": state, "targets": targets, "applied": applied}


def finish_preset(session):
    """还原 → 回读校验 → 统一报告（任何一步失败都让 ok=False）。"""
    mod = session["mod"]
    restored = mod.restore_preset(session["state"], session["targets"])
    verified = mod.verify_preset(session["state"], session["targets"])
    return mod.preset_report(session["state"], session.get("applied"), restored, verified)


def failure_report(preset, scope, exc):
    """finish 本身抛异常时的兜底报告（不能静默当还原成功）。"""
    return {
        "name": str(preset),
        "scope": scope,
        "ok": False,
        "applied": [],
        "apply_errors": [{"attr": "preset", "error": "%s: %s" % (type(exc).__name__, exc)}],
        "restore_errors": [],
        "restored": {"ok": False, "checked": 0, "mismatches": []},
        "checked": 0,
        "mismatches": [],
        "skipped": [],
    }


__all__ = ["start_preset", "finish_preset", "failure_report"]
