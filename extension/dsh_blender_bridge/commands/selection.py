""" Selection and collection payload commands. """

import bpy
import time
import os

from ..selection.caps import SELECTION_COLLECTION_ROWS, SELECTION_PAYLOAD_OBJECTS
from ..selection.payload import read_sub_selection
from ..recorders.activity import get_activity_tracker

def _scene_meta():
    """(scene_name, blend_basename) — shared by both payload builders."""
    scene_name = None
    try:
        scene_name = bpy.context.scene.name if bpy.context.scene else None  # pyright: ignore[reportAttributeAccessIssue]
    except Exception:
        scene_name = None
    file_name = None
    try:
        filepath = bpy.data.filepath
        file_name = os.path.basename(filepath) if filepath else None
    except Exception:
        file_name = None
    return {"name": scene_name, "file": file_name}


def best_collection_for_selection():
    """当前选中对象里"最代表"的集合（出现在最多选中对象上的那个）；没有就 None。"""
    try:
        selected = list(bpy.context.selected_objects or [])
    except Exception:
        selected = []
    counts = {}
    for obj in selected:
        try:
            collections = list(obj.users_collection or [])
        except Exception:
            collections = []
        for coll in collections:
            try:
                counts[coll.name] = counts.get(coll.name, 0) + 1
            except Exception:
                continue
    if not counts:
        return None
    name = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
    try:
        return bpy.data.collections.get(name)
    except Exception:
        return None


def on_selection_mode_update(self, context):
    """切到「集合」模式时：若还没选集合，自动用当前选中对象最常出现的集合。"""
    try:
        if getattr(self, "dshbb_selection_mode", "MULTI") == "COLLECTION" and getattr(self, "dshbb_collection_target", None) is None:
            best = best_collection_for_selection()
            if best is not None:
                self.dshbb_collection_target = best
    except Exception:
        pass


def selection_collection_summary(selected, cap=SELECTION_COLLECTION_ROWS):
    """Selected objects grouped by their direct collections: [{name, count}] (count desc)."""
    counts = {}
    for obj in selected:
        seen = set()
        try:
            collections = list(obj.users_collection or [])
        except Exception:
            collections = []
        for coll in collections:
            try:
                coll_name = coll.name
            except Exception:
                continue
            if coll_name in seen:
                continue
            seen.add(coll_name)
            counts[coll_name] = counts.get(coll_name, 0) + 1
    rows = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:cap]
    return [{"name": name, "count": count} for name, count in rows]


def _scene_objects_within(selected, cap=SELECTION_PAYLOAD_OBJECTS):
    """Type and physical dimensions in millimeters for up to `cap` selected objects."""
    scene = getattr(bpy.context, "scene", None)
    unit_settings = getattr(scene, "unit_settings", None)
    meters_per_unit = float(getattr(unit_settings, "scale_length", 1.0) or 1.0)
    millimeters_per_unit = meters_per_unit * 1000.0

    objects = []
    for obj in selected[:cap]:
        entry = {"name": obj.name, "type": getattr(obj, "type", "UNKNOWN")}
        try:
            dims = obj.dimensions
            entry["dimensions_mm"] = [
                round(float(value) * millimeters_per_unit, 1) for value in (dims.x, dims.y, dims.z)
            ]
        except Exception:
            pass
        objects.append(entry)
    return objects


def build_selection_payload(include_current_command=True):
    """Build the v1 selection payload pushed to `POST /host/selection` (no network)."""
    tracker = get_activity_tracker()
    selection = tracker.tick(force=True) or {"count": 0, "names": [], "active": None,
                                             "mode": "UNKNOWN", "truncated": False}
    try:
        selected = list(bpy.context.selected_objects or [])
    except Exception:
        selected = []
    selection_payload = {
        "kind": "objects",
        "count": selection.get("count", 0),
        "names": list(selection.get("names") or []),
        "truncated": bool(selection.get("truncated")),
        "active": selection.get("active"),
        "mode": selection.get("mode"),
        "objects": _scene_objects_within(selected),
        # v2.3：选中对象分布在哪些集合（多件装配体时让 DSH/模型先看到"集合"这一层）
        "collections": selection_collection_summary(selected),
    }
    # v2.4：编辑/姿态模式的子元素（顶点/边/面、骨骼、曲线/晶格点）
    sub = read_sub_selection()
    if sub is not None:
        selection_payload["sub"] = sub
    return {
        "v": 1,
        "source": "blender-addon",
        "sent_at": int(round(time.time() * 1000)),
        "selection": selection_payload,
        "scene": _scene_meta(),
        "activity": tracker.snapshot(include_current_command=include_current_command),
    }


def _scene_collection_parents(root):
    """Visit each linked collection once, while considering every incoming link."""
    parents = {}
    pending = [root]
    while pending:
        parent = pending.pop()
        for child in parent.children:
            if child == root:  # The scene's master collection is not a row.
                continue
            if child not in parents:
                parents[child] = parent
                pending.append(child)
            elif parents[child] != parent:
                parents[child] = None  # There is no unique parent.
    return parents


def build_collections_payload(limit=200):
    """List scene collections with object counts for the N panel / model query."""
    try:
        selected_names = {obj.name for obj in (bpy.context.selected_objects or [])}
    except Exception:
        selected_names = set()
    root = getattr(bpy.context.scene, "collection", None)
    parents = _scene_collection_parents(root) if root is not None else {}
    rows = []
    for collection, parent in parents.items():
        try:
            members = list(collection.objects)
        except Exception:
            members = []
        rows.append({
            "name": collection.name,
            "count": len(members),
            "selected_count": sum(1 for obj in members if obj.name in selected_names),
            "parent": parent.name if parent is not None and parent != root else None,
        })
    rows.sort(key=lambda row: (-row["count"], row["name"]))
    try:
        limit = max(1, int(limit))
    except Exception:
        limit = 200
    return {"count": len(rows), "returned": min(len(rows), limit),
            "collections": rows[:limit], "scene": _scene_meta()}


class SelectionCommands:
    def get_selection(self):
        """v1.8：当前 Blender 原生选中（名字/类型/活动对象/模式/场景），供模型或面板查询。"""
        try:
            payload = build_selection_payload(include_current_command=False)
            out = dict(payload.get("selection") or {})
            scene = payload.get("scene") or {}
            out["scene"] = scene.get("name")
            out["file"] = scene.get("file")
            out["activity"] = payload.get("activity")
            return out
        except Exception as e:
            print(f"Error getting selection: {str(e)}")
            return {"error": str(e)}

    def get_collections(self, limit: int = 200):
        """v1.8：列场景集合（名字 / 对象数 / 其中被选中的数量）。"""
        try:
            return build_collections_payload(limit=limit)
        except Exception as e:
            print(f"Error listing collections: {str(e)}")
            return {"error": str(e)}
