""" Main-thread pre-write gate, synchronous depsgraph flush, CAS & GUI undo (#56). """

import bpy

from ..receipts import failure_receipt

_SHADER_ASPECTS = frozenset({"materials", "world"})


def flush_agent_depsgraph(bpy_mod=None):
    """Flush pending depsgraph updates synchronously before exiting agent suppression."""
    mod = bpy if bpy_mod is None else bpy_mod
    try:
        ctx = getattr(mod, "context", None)
        view_layer = getattr(ctx, "view_layer", None) if ctx is not None else None
        update_fn = getattr(view_layer, "update", None) if view_layer is not None else None
        if callable(update_fn):
            update_fn()
            return True
    except Exception:
        pass
    return False


def push_gui_undo(bpy_mod=None, message="DSH: commit"):
    """Record one Blender undo step in GUI mode; strict no-op in headless/background mode."""
    mod = bpy if bpy_mod is None else bpy_mod
    try:
        app = getattr(mod, "app", None)
        if getattr(app, "background", True):
            return False
        ops = getattr(mod, "ops", None)
        ed = getattr(ops, "ed", None) if ops is not None else None
        undo_push = getattr(ed, "undo_push", None) if ed is not None else None
        if not callable(undo_push):
            return False
        label = str(message or "DSH: commit")[:120]
        undo_push(message=label)
        return True
    except Exception:
        return False


def edit_mode_objects(bpy_mod=None):
    """Return `(context_mode, sorted_object_names)` currently in EDIT mode."""
    mod = bpy if bpy_mod is None else bpy_mod
    ctx = getattr(mod, "context", None)
    if ctx is None:
        return ("OBJECT", [])
    ctx_mode = str(getattr(ctx, "mode", "") or "OBJECT")
    names = set()
    if ctx_mode.startswith("EDIT"):
        try:
            for obj in list(getattr(ctx, "objects_in_mode", None) or []):
                name = str(getattr(obj, "name", "") or "").strip()
                if name:
                    names.add(name)
        except Exception:
            pass
        edit_obj = getattr(ctx, "edit_object", None)
        edit_name = str(getattr(edit_obj, "name", "") or "").strip() if edit_obj is not None else ""
        if edit_name:
            names.add(edit_name)
    active = getattr(ctx, "active_object", None)
    if active is not None and str(getattr(active, "mode", "") or "") == "EDIT":
        active_name = str(getattr(active, "name", "") or "").strip()
        if active_name:
            names.add(active_name)
    return (ctx_mode, sorted(names))


def _vec3_round(value):
    try:
        return [round(float(value[i]), 6) for i in range(3)]
    except Exception:
        return None


def object_cas_fingerprint(obj):
    """Lightweight deterministic object fingerprint for optional CAS pre-checks."""
    if obj is None:
        return None
    fp = {
        "name": str(getattr(obj, "name", "") or ""),
        "type": str(getattr(obj, "type", "") or ""),
        "location": _vec3_round(getattr(obj, "location", None)),
        "rotation": _vec3_round(getattr(obj, "rotation_euler", None)),
        "scale": _vec3_round(getattr(obj, "scale", None)),
        "verts": None,
        "polygons": None,
        "materials": [],
    }
    data = getattr(obj, "data", None)
    if fp["type"] == "MESH" and data is not None:
        try:
            fp["verts"] = len(getattr(data, "vertices", ()) or ())
            fp["polygons"] = len(getattr(data, "polygons", ()) or ())
        except Exception:
            pass
    try:
        mats = []
        for slot in list(getattr(obj, "material_slots", ()) or ()):
            mat = getattr(slot, "material", None)
            if mat is not None:
                mats.append(str(getattr(mat, "name", "") or ""))
        fp["materials"] = mats
    except Exception:
        pass
    return fp


def check_cas(cas_spec, bpy_mod=None):
    """Verify `{object_name: expected_fp_or_None}` against live `bpy.data.objects`."""
    if not isinstance(cas_spec, dict) or not cas_spec:
        return []
    mod = bpy if bpy_mod is None else bpy_mod
    objects = getattr(getattr(mod, "data", None), "objects", None)
    if objects is None:
        return []
    mismatches = []
    for name, expected in cas_spec.items():
        try:
            obj = objects.get(name)
        except Exception:
            obj = None
        live = object_cas_fingerprint(obj)
        if expected is None:
            if live is not None:
                mismatches.append({"object": name, "reason": "unexpected_exists"})
            continue
        if live is None:
            mismatches.append({"object": name, "reason": "object_deleted"})
            continue
        if isinstance(expected, dict):
            diffs = [k for k, v in expected.items() if live.get(k) != v]
            if diffs:
                mismatches.append({"object": name, "reason": "fingerprint_changed", "fields": diffs})
    return mismatches


def _normalized_scopes(scopes, targets):
    out = []
    for item in list(scopes or []):
        if isinstance(item, dict):
            kind = str(item.get("kind") or "").strip()
            value = str(item.get("value") or "").strip()
            if kind:
                out.append((kind, value))
    for name in list(targets or []):
        text = str(name or "").strip()
        if text:
            out.append(("object", text))
    return out or [("exclusive", "")]


def scope_overlaps_object(name, scopes, targets=None):
    """True when an object name intersects the declared write scopes/targets."""
    for kind, value in _normalized_scopes(scopes, targets):
        if kind == "exclusive":
            return True
        if kind == "object" and value == name:
            return True
        if kind == "prefix" and value and name.startswith(value):
            return True
        if kind == "collection":
            return True
    return False


def _node_tree_overlaps_aspect(tree_type, aspect_value):
    if tree_type == "ShaderNodeTree":
        return aspect_value in _SHADER_ASPECTS
    if tree_type == "CompositorNodeTree":
        return aspect_value == "compositor"
    if tree_type == "GeometryNodeTree":
        return False
    return aspect_value in ("materials", "compositor", "world")


def scope_overlaps_edit(edit, scopes, targets=None):
    """Mirror Gateway `overlaps()` for main-thread pending-edit checks."""
    kind = str(edit.get("kind") or "")
    name = str(edit.get("name") or "")
    members = list(edit.get("collections") or edit.get("objects") or [])
    for skind, svalue in _normalized_scopes(scopes, targets):
        if skind == "exclusive":
            return True
        if kind == "object":
            if skind == "object" and name == svalue:
                return True
            if skind == "collection" and svalue in members:
                return True
            if skind == "prefix" and svalue and name.startswith(svalue):
                return True
        elif kind == "collection":
            if skind == "collection" and name == svalue:
                return True
            if skind == "object" and svalue in members:
                return True
            if skind == "prefix" and svalue and any(m.startswith(svalue) for m in members):
                return True
        elif kind == "material":
            if skind == "aspect" and svalue == "materials":
                return True
            if skind in ("object", "collection", "prefix") and svalue in members:
                return True
        elif kind == "world" and skind == "aspect" and svalue == "world":
            return True
        elif kind == "node_tree" and skind == "aspect":
            if _node_tree_overlaps_aspect(str(edit.get("tree_type") or ""), svalue):
                return True
    return False


def evaluate_pre_write_gate(tracker, write_guard, cmd_type, bpy_mod=None, report_cb=None):
    """Main-thread pre-write gate: blocks modal, EDIT mode, unreported human edits & CAS."""
    if not isinstance(write_guard, dict) or not write_guard.get("enabled", True):
        return None
    tracker.detect_deleted_objects()
    scopes = write_guard.get("scopes")
    targets = write_guard.get("targets")

    modal = tracker._modal_operators()
    if modal:
        return failure_receipt(
            "session",
            root_cause="human is running a modal operator in Blender: " + ", ".join(modal),
            fix="Wait for the user to finish or cancel the modal operation, then retry.",
            fallback={"kind": "unavailable", "summary": "command blocked before execution"},
            evidence={"command": cmd_type, "modal_operators": modal},
            code="human_busy",
        )

    mode, editing = edit_mode_objects(bpy_mod)
    conflicting_edit = [n for n in editing if scope_overlaps_object(n, scopes, targets)]
    if conflicting_edit:
        return failure_receipt(
            "session",
            root_cause="target object is currently in Blender EDIT mode: " + ", ".join(conflicting_edit),
            fix="Ask the user to switch back to Object Mode (or narrow write_scope to another object).",
            fallback={"kind": "unavailable", "summary": "command blocked before execution"},
            evidence={"command": cmd_type, "mode": mode, "edit_mode_objects": conflicting_edit},
            code="human_edit_mode",
        )

    pending = [e for e in tracker.peek_human_edits() if scope_overlaps_edit(e, scopes, targets)]
    if pending:
        if callable(report_cb):
            try:
                report_cb()
            except Exception:
                pass
        changed = [{"kind": e.get("kind"), "name": e.get("name"), "revision": e.get("revision")} for e in pending]
        return failure_receipt(
            "session",
            root_cause="unreported human edits detected on main thread before write",
            fix="Re-read the scene and call blender_session action=mark_read before retrying.",
            fallback={"kind": "unavailable", "summary": "command blocked before execution"},
            evidence={"command": cmd_type, "changed": changed, "source": "main_thread_gate"},
            code="human_modified",
        )

    mismatches = check_cas(write_guard.get("cas"), bpy_mod)
    if mismatches:
        return failure_receipt(
            "session",
            root_cause="CAS fingerprint mismatch: target object changed or was deleted",
            fix="Re-read the target object state and refresh CAS expectations before retrying.",
            fallback={"kind": "unavailable", "summary": "command blocked before execution"},
            evidence={"command": cmd_type, "mismatches": mismatches},
            code="cas_mismatch",
        )
    return None
