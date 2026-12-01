""" Activity tracking state machine and handlers. """

import bpy
import time
from contextlib import suppress
from bpy.app.handlers import persistent

from ..protocol import HUMAN_EDIT_MEMBER_LIMIT
from ..selection.caps import SELECTION_PAYLOAD_NAMES
from .user_edit import edit_recorder

HUMAN_ACTIVE_WINDOW_S = 1.5
AGENT_ACTIVE_WINDOW_S = 1.5
ACTIVITY_TICK_MIN_INTERVAL_S = 0.2


SELECTION_ACTIVITY_NAMES = 8


MAX_MODAL_OPERATORS = 8

# #27：观察态（可见性 / 视图层与排除 / 活动相机）只改「怎么看」，只有实质数据改动
# 才该挡住 AI 的写门。判定不靠猜：带 is_updated_geometry/transform/shading 的更新就是
# 数据改动（**数据标志永远优先**），否则看指纹。每条记录都带 evidence，Gateway 侧有
# 纯函数据此复算并升/降级，addon 标错也能被还原。
# 视口旋转 / 缩放不产生 depsgraph 更新（导航不是 ID 数据变更，本 addon 只挂了
# undo_post / redo_post / depsgraph_update_post 三个 handler），因此不可观测、无需分类。
HUMAN_VIEW_TRACK_MAX = 1024
HUMAN_VIEW_REFRESH_PER_TICK = 256
MAX_MEMBERS = HUMAN_EDIT_MEMBER_LIMIT
MAX_VIEW_EVENTS = 128
_ITEM_CAP = 512

_DATA_FLAGS = ("is_updated_geometry", "is_updated_transform", "is_updated_shading")
_OBJECT_VIEW_FIELDS = ("hide_viewport", "hide_render", "hide_get", "display_type")
_COLLECTION_VIEW_FIELDS = ("hide_viewport", "hide_render")
_LAYER_SCAN_MAX = 256
_LAYER_DEPTH_MAX = 8


# --- pure helpers (no bpy state; directly unit-tested) ------------------------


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


class ActivityTracker:
    """Unified human/agent activity + native selection snapshot (main thread only)."""

    def __init__(self):
        self._recorder = None
        self._last_human_at = 0.0
        self._last_human_kind = None
        self._last_agent_at = 0.0
        self._last_tick = 0.0
        self._selection_fp = None
        self._selection = {"count": 0, "names": [], "active": None,
                           "mode": "OBJECT", "truncated": False}
        self._modal = []
        self._scene = None
        self._human_edits = {}
        self._view_events = {}
        self._edit_revision = 0
        # #27 观察态基线：kind:name → {kind, name, fp}，以及场景级指纹。
        self._view_state = {}
        self._scene_view_fp = None
        self._view_cursor = 0
        self._observations = 0
        self._baselined = 0

    def attach(self, recorder):
        self._recorder = recorder
        self._resync()

    def _suppressed(self):
        return bool(self._recorder is not None and self._recorder._suppressed)

    @property
    def agent_depth(self):
        return 0 if self._recorder is None else int(self._recorder._agent_depth)

    @property
    def observation_count(self):
        """How many depsgraph updates were classified as pure observation (#27)."""
        return self._observations

    @property
    def baselined_count(self):
        """How many updates only seeded the first baseline (never recorded)."""
        return self._baselined

    def note_human(self, kind, now=None):
        """Record a human-originated action; agent-issued commands are ignored."""
        if self._suppressed():
            return
        self._last_human_at = time.time() if now is None else float(now)
        self._last_human_kind = str(kind or "activity")

    def note_agent_end(self, now=None):
        """Mark that an agent command just finished (so its side effects are not blamed on the human)."""
        self._last_agent_at = time.time() if now is None else float(now)

    def _remember_view(self, key, kind, name, fingerprint):
        if key not in self._view_state and len(self._view_state) >= HUMAN_VIEW_TRACK_MAX:
            self._view_state.pop(next(iter(self._view_state)))
        self._view_state[key] = {"kind": kind, "name": name, "fp": fingerprint}

    @staticmethod
    def _lookup(kind, name):
        data = getattr(bpy, "data", None)
        table = getattr(data, "collections" if kind == "collection" else "objects", None)
        if table is None:
            return None
        try:
            return table.get(name)
        except Exception:
            return None

    def refresh_view_baselines(self, full=False):
        """Refresh known view fingerprints in a bounded rotating window.

        No scene iteration: only the id-blocks we already learned about (from a
        depsgraph update) are re-read, HUMAN_VIEW_REFRESH_PER_TICK at a time. A
        large scene therefore costs a fixed amount per tick instead of an O(N) walk
        (#27：不遍历场景), and a first sight of an object is handled by the update
        that touched it.
        """
        keys = list(self._view_state.keys())
        picked, self._view_cursor = rotation_slice(
            keys, self._view_cursor, HUMAN_VIEW_REFRESH_PER_TICK, full
        )
        for key in picked:
            record = self._view_state.get(key)
            if record is None:
                continue
            idblock = self._lookup(record["kind"], record["name"])
            if idblock is None:
                self._view_state.pop(key, None)
                continue
            record["fp"] = view_fingerprint(record["kind"], idblock)

    def note_depsgraph(self, depsgraph, now=None):
        """Record every depsgraph update with the facts that classify it.

        Agent dispatches hold AgentCommandGate, and depsgraph evaluation can land
        just after the command context exits. Those updates are **not dropped**
        (#27：agent 窗口不丢事件): they are recorded with `origin='agent_window'` and
        `approximate=True`, and the Gateway policy decides what to do with them
        (today: visible, never blocking — an agent must not block itself).
        """
        now = time.time() if now is None else float(now)
        origin = "agent_window" if (self._suppressed() or self.agent_active(now)) else "human"
        try:
            updates = list(depsgraph.updates)
        except Exception:
            return
        scene_fp = scene_fingerprint()
        baseline = self._scene_view_fp is not None
        scene_signals = scene_changes(self._scene_view_fp, scene_fp) if baseline else []
        self._scene_view_fp = scene_fp
        observed_here = 0
        for update in updates:
            try:
                idblock = update.id
            except Exception:
                continue
            kind = None
            if isinstance(idblock, bpy.types.Object):
                kind = "object"
            elif isinstance(idblock, bpy.types.Collection):
                kind = "collection"
            if kind is None:
                continue
            name = str(getattr(idblock, "name", "") or "")
            if not name:
                continue
            key = kind + ":" + name
            fingerprint = view_fingerprint(kind, idblock)
            previous = self._view_state.get(key)
            view_signals = fingerprint_changes(previous["fp"], fingerprint) if previous else []
            data_flags = data_flag_names(update)
            truncated = previous is None and len(self._view_state) >= HUMAN_VIEW_TRACK_MAX
            decision, reason = classify_signals(
                baseline, data_flags, view_signals, scene_signals, truncated
            )
            self._remember_view(key, kind, name, fingerprint)
            evidence = {
                "decision": decision,
                "reason": reason,
                "data_flags": data_flags,
                "view_signals": view_signals,
                "scene_signals": scene_signals,
            }
            if truncated:
                evidence["degraded"] = "coverage_truncated"
            if decision == "baseline":
                self._baselined += 1
                continue
            if decision == "view":
                self._observations += 1
                observed_here += 1
                self._remember_view_event(key, kind, name, now, evidence)
                continue
            self._record_edit(key, kind, name, idblock, now, origin, evidence)
        if observed_here:
            # 人确实在动：面板/在场照常显示人类活动，只是不脏写门。
            self.note_human("view", now)

    def _remember_view_event(self, key, kind, name, now, evidence):
        if key not in self._view_events and len(self._view_events) >= MAX_VIEW_EVENTS:
            self._view_events.pop(next(iter(self._view_events)))
        self._view_events[key] = {
            "kind": kind,
            "name": name,
            "at": now,
            "evidence": dict(evidence),
        }

    def _record_edit(self, key, kind, name, idblock, now, origin, evidence):
        self._edit_revision += 1
        if key not in self._human_edits and len(self._human_edits) >= _ITEM_CAP:
            self._human_edits.pop(next(iter(self._human_edits)))
        record = {
            "kind": kind,
            "name": name,
            "revision": self._edit_revision,
            "at": now,
            "origin": origin,
            "approximate": origin != "human",
            "evidence": dict(evidence),
        }
        members = membership_names(kind, idblock)
        if members:
            record["collections" if kind == "object" else "objects"] = members
        self._human_edits[key] = record

    def drain_human_edits(self):
        """Return and clear the pending data-change records for the Gateway."""
        edits = list(self._human_edits.values())
        self._human_edits.clear()
        return edits

    def drain_view_observations(self):
        """Return and clear the observation records (facts only; the Gateway decides)."""
        views = list(self._view_events.values())
        self._view_events.clear()
        return views

    def _resync(self):
        """Drop the previous selection fingerprint after agent commands (avoids a false 'human' event)."""
        self._selection_fp = None
        # The agent just changed the scene: rebase the view baselines so a later
        # human data edit is not mistaken for "the agent's change was a view change".
        self._scene_view_fp = scene_fingerprint()
        self.refresh_view_baselines(full=True)

    @staticmethod
    def _modal_operators():
        try:
            win = bpy.context.window
            ops = list(getattr(win, "modal_operators", []) or []) if win is not None else []
        except Exception:
            return []
        out = []
        for op in ops[:MAX_MODAL_OPERATORS]:
            try:
                out.append(str(getattr(op, "bl_idname", None) or getattr(op, "name", None) or "modal"))
            except Exception:
                out.append("modal")
        return out

    @staticmethod
    def _read_selection():
        try:
            selected = list(bpy.context.selected_objects or [])
        except Exception:
            selected = []
        count = len(selected)
        names = [obj.name for obj in selected[:SELECTION_PAYLOAD_NAMES]]
        try:
            active = getattr(bpy.context.active_object, "name", None)
        except Exception:
            active = None
        try:
            mode = str(bpy.context.mode)
        except Exception:
            mode = "UNKNOWN"
        return {"count": count, "names": names, "active": active, "mode": mode,
                "truncated": count > len(names)}

    def tick(self, now=None, force=False):
        """Poll modal state + native selection; throttled to ACTIVITY_TICK_MIN_INTERVAL_S."""
        now = time.time() if now is None else float(now)
        if not force and (now - self._last_tick) < ACTIVITY_TICK_MIN_INTERVAL_S:
            return self._selection
        self._last_tick = now
        self._modal = self._modal_operators()
        if self._modal and not self._suppressed():
            self.note_human("modal:" + self._modal[0], now)
        sel = self._read_selection()
        fingerprint = (sel["count"], sel["active"], sel["mode"],
                       None if sel["truncated"] else tuple(sel["names"]))
        if self._selection_fp is not None and fingerprint != self._selection_fp:
            # 刚被 agent 命令改过的选中不算人的操作（否则每次工具调用后都误报 human_active）
            if not self._suppressed() and not self.agent_active(now):
                self.note_human("selection", now)
        self._selection_fp = fingerprint
        self._selection = sel
        # #27：受控地刷新观察态基线（只读已知 id-block，不遍历场景）。
        self.refresh_view_baselines()
        try:
            self._scene = bpy.context.scene.name if bpy.context.scene else None  # pyright: ignore[reportAttributeAccessIssue]
        except Exception:
            self._scene = None
        return sel

    def human_active(self, now=None):
        now = time.time() if now is None else float(now)
        if self._modal:
            return True
        return (now - self._last_human_at) <= HUMAN_ACTIVE_WINDOW_S

    def agent_active(self, now=None):
        now = time.time() if now is None else float(now)
        return self.agent_depth > 0 or (now - self._last_agent_at) <= AGENT_ACTIVE_WINDOW_S

    def snapshot(self, now=None, include_current_command=True):
        """Unified activity snapshot.

        `include_current_command=False` is for **query commands** (get_activity_state /
        get_selection): a query must not report *itself* as "agent is operating", otherwise
        every model-facing query would always say `state=agent`.
        """
        now = time.time() if now is None else float(now)
        self.tick(now)
        depth = self.agent_depth
        if not include_current_command:
            depth = max(0, depth - 1)
        human = self.human_active(now)
        agent = depth > 0 or (now - self._last_agent_at) <= AGENT_ACTIVE_WINDOW_S
        state = "both" if (human and agent) else ("human" if human else ("agent" if agent else "idle"))
        human_idle = None if self._last_human_at <= 0 else max(0, int(round((now - self._last_human_at) * 1000)))
        agent_idle = None if self._last_agent_at <= 0 else max(0, int(round((now - self._last_agent_at) * 1000)))
        sel = dict(self._selection)
        sel["names"] = list(sel.get("names") or [])[:SELECTION_ACTIVITY_NAMES]
        sel["truncated"] = bool(sel.get("truncated") or int(sel.get("count") or 0) > len(sel["names"]))
        return {
            "state": state,
            "human_active": human,
            "agent_active": agent,
            "human_idle_ms": human_idle,
            "agent_idle_ms": agent_idle,
            "last_human_kind": self._last_human_kind,
            "agent_depth": depth,
            "modal_operators": list(self._modal),
            "mode": sel.get("mode", "UNKNOWN"),
            "selection": sel,
            "windows_ms": {"human": int(HUMAN_ACTIVE_WINDOW_S * 1000),
                           "agent": int(AGENT_ACTIVE_WINDOW_S * 1000)},
            "scene": self._scene,
            "observations": self._observations,
            "baselined": self._baselined,
            "ts": now,
            "source": "addon",
        }


_activity_tracker = ActivityTracker()
_activity_tracker.attach(edit_recorder)


def get_activity_tracker():
    return _activity_tracker


@persistent
def _dshbb_activity_undo_post(scene, depsgraph=None):
    tracker = get_activity_tracker()
    tracker.note_human("undo")
    tracker.tick(force=True)


@persistent
def _dshbb_activity_redo_post(scene, depsgraph=None):
    tracker = get_activity_tracker()
    tracker.note_human("redo")
    tracker.tick(force=True)


@persistent
def _dshbb_activity_depsgraph_post(scene, depsgraph=None):
    try:
        tracker = get_activity_tracker()
        if depsgraph is not None:
            tracker.note_depsgraph(depsgraph)
        tracker.tick()
    except Exception:
        pass


def register_activity_handlers():
    """Always-on, local-only activity detection (no persistence, no network)."""
    handlers = [
        (bpy.app.handlers.undo_post, _dshbb_activity_undo_post),
        (bpy.app.handlers.redo_post, _dshbb_activity_redo_post),
        (bpy.app.handlers.depsgraph_update_post, _dshbb_activity_depsgraph_post),
    ]
    for handler_list, handler in handlers:
        if handler not in handler_list:
            handler_list.append(handler)


def unregister_activity_handlers():
    handlers = [
        (bpy.app.handlers.undo_post, _dshbb_activity_undo_post),
        (bpy.app.handlers.redo_post, _dshbb_activity_redo_post),
        (bpy.app.handlers.depsgraph_update_post, _dshbb_activity_depsgraph_post),
    ]
    for handler_list, handler in handlers:
        with suppress(ValueError):
            handler_list.remove(handler)
