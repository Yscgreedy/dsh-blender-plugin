""" Pure activity classification & fingerprint helpers (no bpy state). """

import bpy

from ..protocol import HUMAN_EDIT_MEMBER_LIMIT

MAX_MEMBERS = HUMAN_EDIT_MEMBER_LIMIT

_DATA_FLAGS = ("is_updated_geometry", "is_updated_transform", "is_updated_shading")
_OBJECT_VIEW_FIELDS = ("hide_viewport", "hide_render", "hide_get", "display_type")
_COLLECTION_VIEW_FIELDS = ("hide_viewport", "hide_render")
_LAYER_SCAN_MAX = 256
_LAYER_DEPTH_MAX = 8


def data_flag_names(update):
    """Which data flags Blender raised for this update (order-stable, deduped)."""
    out = []
    for flag in _DATA_FLAGS:
        try:
            if bool(getattr(update, flag, False)):
                out.append(flag)
        except Exception:
            continue
    return out


def view_fingerprint(kind, idblock):
    """The view-state fingerprint of one id-block (visibility / display only)."""
    if kind == "collection":
        return {field: bool(getattr(idblock, field, False)) for field in _COLLECTION_VIEW_FIELDS}
    hidden = False
    try:
        hide_get = getattr(idblock, "hide_get", None)
        hidden = bool(hide_get()) if callable(hide_get) else False
    except Exception:
        hidden = False
    return {
        "hide_viewport": bool(getattr(idblock, "hide_viewport", False)),
        "hide_render": bool(getattr(idblock, "hide_render", False)),
        "hide_get": hidden,
        "display_type": str(getattr(idblock, "display_type", "") or ""),
    }


def fingerprint_changes(previous, current):
    """Field names whose value changed (sorted); empty means 'nothing view-like moved'."""
    if not previous or not current:
        return []
    changed = []
    for field in sorted(set(previous) | set(current)):
        if previous.get(field) != current.get(field):
            changed.append(field)
    return changed


def _layer_excluded_names(layer_collection):
    """The excluded layer collections of the active view layer, breadth-first, bounded."""
    out = []
    queue = [layer_collection]
    seen = 0
    depth = 0
    while queue and seen < _LAYER_SCAN_MAX and depth <= _LAYER_DEPTH_MAX:
        level = queue
        queue = []
        for node in level:
            if node is None:
                continue
            seen += 1
            try:
                if bool(getattr(node, "exclude", False)):
                    name = str(getattr(node, "name", "") or "")
                    if name:
                        out.append(name)
                for child in list(getattr(node, "children", None) or []):
                    queue.append(child)
            except Exception:
                continue
        depth += 1
    return tuple(sorted(out))


def scene_fingerprint():
    """Scene-level view switches: active camera, view-layer name, excluded layer collections."""
    camera = None
    try:
        scene = getattr(bpy.context, "scene", None)
        cam = getattr(scene, "camera", None) if scene is not None else None
        if cam is not None:
            camera = str(getattr(cam, "name", "") or "") or None
    except Exception:
        camera = None
    layer = ""
    layer_collection = None
    try:
        view_layer = getattr(bpy.context, "view_layer", None)
        layer = str(getattr(view_layer, "name", "") or "")
        layer_collection = getattr(view_layer, "layer_collection", None)
    except Exception:
        layer = ""
        layer_collection = None
    excluded = _layer_excluded_names(layer_collection) if layer_collection is not None else ()
    return {"camera": camera, "view_layer": layer, "excluded": excluded}


def scene_changes(previous, current):
    """Scene-level fingerprints that moved ('camera' / 'view_layer' / 'excluded')."""
    if not previous or not current:
        return []
    return [field for field in sorted(current) if previous.get(field) != current.get(field)]


def classify_signals(baseline, data_flags, view_signals, scene_signals, truncated=False):
    """The single decision: ('data' | 'view' | 'baseline', reason).

    Order is the contract (#27：数据标志优先): **data flags always win**, so a
    visibility toggle that happens together with a transform edit is recorded as
    data; a view classification needs a silent flag set plus a changed fingerprint;
    with no baseline the batch only seeds the baseline (never invents an edit).
    """
    if not baseline:
        return ("baseline", "no_baseline")
    if data_flags:
        return ("data", "data_flag:" + ",".join(data_flags))
    if truncated:
        return ("data", "truncated_snapshot")
    if view_signals:
        return ("view", "view:" + ",".join(view_signals))
    if scene_signals:
        return ("view", "scene:" + ",".join(scene_signals))
    return ("data", "unexplained")


def rotation_slice(keys, cursor, per_tick, full=False):
    """The (keys_this_tick, next_cursor) slice of a rotating refresh window."""
    total = len(keys)
    if not total:
        return ([], 0)
    if full or total <= per_tick:
        return (list(keys), 0)
    start = cursor % total
    picked = [keys[(start + index) % total] for index in range(per_tick)]
    return (picked, (start + per_tick) % total)


def clamp_names(values, limit=MAX_MEMBERS):
    """Trim/dedupe/cap one membership list; unusable entries are dropped, never guessed."""
    out = []
    seen = set()
    for value in list(values or []):
        name = str(value or "").strip()
        if not name or name in seen:
            continue
        seen.add(name)
        out.append(name)
        if len(out) >= limit:
            break
    return out


def _names(seq, limit=MAX_MEMBERS):
    out = []
    try:
        items = list(seq or [])
    except Exception:
        return out
    for item in items[:limit]:
        try:
            name = str(getattr(item, "name", "") or "").strip()
        except Exception:
            continue
        if name:
            out.append(name)
    return out


def membership_names(kind, idblock):
    """Known membership: an object's collections (users_collection) or a collection's objects."""
    field = "users_collection" if kind == "object" else "objects"
    try:
        return clamp_names(_names(getattr(idblock, field, None)))
    except Exception:
        return []
