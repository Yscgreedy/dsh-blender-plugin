""" Pure activity classification & fingerprint helpers (no bpy state). """

import time

import bpy

from ..protocol import HUMAN_EDIT_MEMBER_LIMIT

MAX_MEMBERS = HUMAN_EDIT_MEMBER_LIMIT

# How long a batch an agent command already consumed may be recognised again (#87).
ECHO_WINDOW_S = 2.0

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


def scene_names_fingerprint() -> "dict[str, object]":
    """The O(1) half of the scene fingerprint: active camera + view-layer names.

    Split out for #74: the depsgraph hot path can compare these two names on every
    update (two attribute reads) and only pay for the excluded-layer BFS when one of
    them moved, a scene/collection update arrived, or the tick interval elapsed.
    """
    camera = None
    try:
        scene = getattr(bpy.context, "scene", None)
        cam = getattr(scene, "camera", None) if scene is not None else None
        if cam is not None:
            camera = str(getattr(cam, "name", "") or "") or None
    except Exception:
        camera = None
    layer = ""
    try:
        view_layer = getattr(bpy.context, "view_layer", None)
        layer = str(getattr(view_layer, "name", "") or "")
    except Exception:
        layer = ""
    return {"camera": camera, "view_layer": layer}


def scene_fingerprint() -> "dict[str, object]":
    """Scene-level view switches: active camera, view-layer name, excluded layer collections."""
    out = scene_names_fingerprint()
    layer_collection = None
    try:
        view_layer = getattr(bpy.context, "view_layer", None)
        layer_collection = getattr(view_layer, "layer_collection", None)
    except Exception:
        layer_collection = None
    out["excluded"] = _layer_excluded_names(layer_collection) if layer_collection is not None else ()
    return out


def object_count():
    """len(bpy.data.objects) in O(1), or None when the table cannot be measured (#74)."""
    table = getattr(getattr(bpy, "data", None), "objects", None)
    if table is None:
        return None
    try:
        return len(table)
    except Exception:
        return None


def scene_fingerprint_needed(cached, scanned_at, now, interval_s) -> bool:
    """Whether the excluded-layer BFS has to run for this depsgraph update (#74).

    It must run without a baseline, once per tick interval, when a scene/collection
    update is in the batch, or when the O(1) camera/view-layer names moved. Otherwise
    the cached fingerprint (excluded tuple included) is reused.
    """
    if cached is None or (now - scanned_at) >= interval_s:
        return True
    names = scene_names_fingerprint()
    return any(cached.get(field) != value for field, value in names.items())


def updates_touch_membership(updates) -> bool:
    """A scene/collection update in this batch can move collection membership (#74)."""
    types_mod = getattr(bpy, "types", None)
    classes = tuple(
        cls for cls in (getattr(types_mod, "Scene", None), getattr(types_mod, "Collection", None)) if cls
    )
    for update in updates:
        try:
            if classes and isinstance(update.id, classes):
                return True
        except Exception:
            continue
    return False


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

# ---------------------------------------------------------------------------
# Agent evaluation echo (#87)
#
# Blender dispatches `depsgraph_update_post` after the operator returned, i.e. after
# agent suppression ended. A read-only agent command leaves geometry/shading flags in
# that batch (`blender_see` renders through a temporary camera; `asm_export` makes the
# exporters evaluate every object), so the batch was attributed to the human and the
# next write was refused with `human_modified`. The tracker claims the batch while
# suppression is still held (see `ActivityTracker.consume_agent_effects`) and the
# signature below recognises the duplicate delivery. The concession is one batch wide:
# a different flag set, a different datablock, or a second delivery is still a human
# edit (#56 keeps its zero blind window).
# ---------------------------------------------------------------------------


def classify_idblock_kind(idblock):
    """Classify an updated ID datablock into a tracked kind, or None."""
    types_mod = getattr(bpy, "types", None)
    if types_mod is None:
        return None
    mapping = (
        ("Object", "object"),
        ("Collection", "collection"),
        ("Material", "material"),
        ("NodeTree", "node_tree"),
        ("World", "world"),
    )
    for attr, kind in mapping:
        cls = getattr(types_mod, attr, None)
        if cls is not None and isinstance(idblock, cls):
            return kind
    return None


def depsgraph_updates(depsgraph):
    """The update list of one depsgraph handle, or [] when it cannot be read."""
    if depsgraph is None:
        return []
    try:
        return list(depsgraph.updates)
    except Exception:
        return []


def pending_depsgraph(bpy_mod=None):
    """The evaluated depsgraph of the running scene (None outside a live GUI)."""
    mod = bpy if bpy_mod is None else bpy_mod
    try:
        return mod.context.evaluated_depsgraph_get()
    except Exception:
        return None


def batch_signature(updates):
    """Order-insensitive identity of one batch: (kind, name, data flags) rows.

    Only datablocks the tracker classifies take part; a Scene/Font/other update is
    not evidence of a human edit and must not make two batches differ.
    """
    rows = []
    for update in updates or ():
        try:
            idblock = update.id
        except Exception:
            continue
        kind = classify_idblock_kind(idblock)
        if kind is None:
            continue
        name = str(getattr(idblock, "name", "") or "")
        if not name:
            continue
        rows.append((kind, name, tuple(data_flag_names(update))))
    return tuple(sorted(rows))


def echo_matches(consumed, updates, now=None):
    """True when `updates` is the duplicate delivery of the batch `consumed`.

    `consumed` is `(signature, at)` as remembered by the tracker. Pure: clearing
    the memory (one shot) is the caller's job, so a test can replay a decision.
    """
    if not consumed:
        return False
    signature, at = consumed
    moment = time.time() if now is None else float(now)
    if (moment - float(at)) > ECHO_WINDOW_S:
        return False
    return batch_signature(updates) == signature
