""" Activity tracking state machine and handlers. """

import bpy
import time
from contextlib import suppress
from bpy.app.handlers import persistent

from ..selection.caps import SELECTION_PAYLOAD_NAMES
from . import signals
from .signals import (
    MAX_MEMBERS,
    clamp_names,
    classify_signals,
    data_flag_names,
    fingerprint_changes,
    membership_names,
    rotation_slice,
    object_count,
    scene_changes,
    scene_fingerprint,
    scene_fingerprint_needed,
    updates_touch_membership,
    view_fingerprint,
)
from .user_edit import edit_recorder

HUMAN_ACTIVE_WINDOW_S = 1.5
AGENT_ACTIVE_WINDOW_S = 1.5
ACTIVITY_TICK_MIN_INTERVAL_S = 0.2
SELECTION_ACTIVITY_NAMES = 8
MAX_MODAL_OPERATORS = 8

HUMAN_VIEW_TRACK_MAX = 1024
HUMAN_VIEW_REFRESH_PER_TICK = 256
MAX_VIEW_EVENTS = 128
_ITEM_CAP = 512

__all__ = [
    "AGENT_ACTIVE_WINDOW_S",
    "ACTIVITY_TICK_MIN_INTERVAL_S",
    "HUMAN_ACTIVE_WINDOW_S",
    "HUMAN_VIEW_REFRESH_PER_TICK",
    "HUMAN_VIEW_TRACK_MAX",
    "MAX_MEMBERS",
    "MAX_MODAL_OPERATORS",
    "MAX_VIEW_EVENTS",
    "SELECTION_ACTIVITY_NAMES",
    "ActivityTracker",
    "classify_signals",
    "clamp_names",
    "data_flag_names",
    "fingerprint_changes",
    "get_activity_tracker",
    "membership_names",
    "register_activity_handlers",
    "rotation_slice",
    "scene_changes",
    "scene_fingerprint",
    "unregister_activity_handlers",
    "view_fingerprint",
]


class ActivityTracker:
    """Unified human/agent activity + native selection snapshot (main thread only)."""

    def __init__(self):
        self._recorder = None
        self._last_human_at = 0.0
        self._last_human_kind = None
        self._last_agent_at = 0.0
        self._last_tick = 0.0
        self._selection_fp = None
        self._selection = {
            "count": 0,
            "names": [],
            "active": None,
            "mode": "OBJECT",
            "truncated": False,
        }
        self._modal = []
        self._scene = None
        self._human_edits = {}
        self._view_events = {}
        self._edit_revision = 0
        self._view_state = {}
        self._known_objects = {}
        self._scene_view_fp = None
        self._scene_fp_at = 0.0
        self._object_count: "int | None" = None
        self._view_cursor = 0
        self._observations = 0
        self._baselined = 0
        self._agent_echo = None  # (signature, at) of the batch an agent command consumed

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
        """Mark that an agent command just finished (for UI presence status)."""
        self._last_agent_at = time.time() if now is None else float(now)

    def _remember_view(self, key, kind, name, fingerprint):
        if key not in self._view_state and len(self._view_state) >= HUMAN_VIEW_TRACK_MAX:
            self._view_state.pop(next(iter(self._view_state)))
        self._view_state[key] = {"kind": kind, "name": name, "fp": fingerprint}

    def _remember_known_object(self, name, idblock, refresh=False):
        """Record collections only for a new object or an explicit refresh (#74)."""
        known = name in self._known_objects
        if not name or (known and not refresh) or self._lookup("object", name) is None:
            return
        if not known and len(self._known_objects) >= HUMAN_VIEW_TRACK_MAX:
            self._known_objects.pop(next(iter(self._known_objects)))
        self._known_objects[name] = membership_names("object", idblock)

    def seed_known_objects(self):
        """Seed known objects after agent commands / attach without touching tick()."""
        data = getattr(bpy, "data", None)
        table = getattr(data, "objects", None)
        if table is None:
            return
        try:
            items = list(table) if not isinstance(table, dict) else list(table.values())
        except Exception:
            return
        seeded = {}
        for obj in items[:HUMAN_VIEW_TRACK_MAX]:
            name = str(getattr(obj, "name", "") or "").strip()
            if name:
                seeded[name] = membership_names("object", obj)
        self._known_objects = seeded
        counted = object_count()
        self._object_count = len(seeded) if counted is None else counted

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

    def detect_deleted_objects(self, now=None):
        """Detect deleted tracked objects via O(1) .get(name) lookups (never iterates bpy.data.objects)."""
        now = time.time() if now is None else float(now)
        deleted = []
        suppressed = self._suppressed()
        for name in list(self._known_objects.keys()):
            if self._lookup("object", name) is not None:
                continue
            saved_cols = self._known_objects.pop(name, [])
            self._view_state.pop("object:" + name, None)
            if suppressed:
                continue
            evidence = {
                "decision": "data",
                "reason": "object_deleted",
                "deleted": True,
                "data_flags": ["object_deleted"],
                "view_signals": [],
                "scene_signals": [],
            }
            record = self._record_edit(
                "object:" + name,
                "object",
                name,
                None,
                now,
                "human",
                evidence,
                extra={"deleted": True},
                members_override=saved_cols,
            )
            deleted.append(record)
        if deleted:
            self.note_human("delete", now)
        return deleted

    def refresh_view_baselines(self, full=False):
        """Refresh known view fingerprints in a bounded rotating window."""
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
            if record["kind"] == "object":
                self._remember_known_object(record["name"], idblock, refresh=True)
        if not self._suppressed():
            self.detect_deleted_objects()

    def _handle_datablock_update(self, kind, name, idblock, data_flags, baseline, now, origin):
        if not baseline:
            self._baselined += 1
            return
        reason = "data_flag:" + ",".join(data_flags) if data_flags else "datablock_update"
        tree_type = ""
        if kind == "node_tree":
            tree_type = str(
                getattr(idblock, "bl_idname", "") or getattr(idblock, "type", "") or ""
            )
        evidence = {
            "decision": "data",
            "reason": reason,
            "data_flags": data_flags,
            "view_signals": [],
            "scene_signals": [],
        }
        extra = {}
        if tree_type:
            evidence["tree_type"] = tree_type
            extra["tree_type"] = tree_type
        self._record_edit(kind + ":" + name, kind, name, idblock, now, origin, evidence, extra=extra)

    def _handle_scene_item_update(
        self, kind, name, idblock, data_flags, baseline, scene_signals, now, origin,
        in_observe=False, membership_dirty=False,
    ):
        key = kind + ":" + name
        fingerprint = view_fingerprint(kind, idblock)
        previous = self._view_state.get(key)
        view_signals = fingerprint_changes(previous["fp"], fingerprint) if previous else []
        truncated = previous is None and len(self._view_state) >= HUMAN_VIEW_TRACK_MAX
        decision, reason = classify_signals(
            baseline, data_flags, view_signals, scene_signals, truncated
        )
        if in_observe and not data_flags and decision == "data":
            decision, reason = "view", "observe_view_layer"
        self._remember_view(key, kind, name, fingerprint)
        if kind == "object":
            self._remember_known_object(name, idblock, refresh=membership_dirty)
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
            return 0
        if decision == "view":
            self._observations += 1
            self._remember_view_event(key, kind, name, now, evidence)
            return 1
        self._record_edit(key, kind, name, idblock, now, origin, evidence)
        return 0

    def consume_agent_effects(self, depsgraph=None, now=None):
        """Claim the depsgraph batch this agent command already computed (#87).

        Runs while suppression is still held (`flush_agent_command_effects`): a read-only
        command's geometry/shading echo is agent-window evidence, and its signature
        recognises the duplicate delivery Blender makes after the command.
        """
        now = time.time() if now is None else float(now)
        depsgraph = depsgraph or signals.pending_depsgraph()
        signature = signals.batch_signature(signals.depsgraph_updates(depsgraph))
        if not signature:
            return 0
        self.note_depsgraph(depsgraph, now)
        self._agent_echo = (signature, now)
        return len(signature)

    def note_depsgraph(self, depsgraph, now=None):
        """Record every depsgraph update with zero post-command blind window (#56)."""
        now = time.time() if now is None else float(now)
        origin = "agent_window" if self._suppressed() else "human"
        updates = signals.depsgraph_updates(depsgraph)
        # One shot (#87): the duplicate delivery of the consumed batch.
        if self._agent_echo is not None and signals.echo_matches(self._agent_echo, updates, now):
            self._agent_echo = None
            return
        previous_fp = self._scene_view_fp
        baseline = previous_fp is not None
        # #74: the excluded-layer BFS ran on every update (every transform frame).
        membership_dirty = updates_touch_membership(updates)
        if membership_dirty or scene_fingerprint_needed(
            previous_fp, self._scene_fp_at, now, ACTIVITY_TICK_MIN_INTERVAL_S
        ):
            self._scene_view_fp = scene_fingerprint()
            self._scene_fp_at = now
        scene_signals = scene_changes(previous_fp, self._scene_view_fp) if baseline else []
        scene = getattr(bpy.context, "scene", None)
        vl = getattr(bpy.context, "view_layer", None)
        in_observe = bool(getattr(scene, "dshbb_observe_mode", False)) and getattr(vl, "name", "") == "_DSH_Observe"
        observed_here = 0
        for update in updates:
            try:
                idblock = update.id
            except Exception:
                continue
            kind = signals.classify_idblock_kind(idblock)
            if kind is None:
                continue
            name = str(getattr(idblock, "name", "") or "")
            if not name:
                continue
            data_flags = data_flag_names(update)
            if kind in ("material", "node_tree", "world"):
                self._handle_datablock_update(kind, name, idblock, data_flags, baseline, now, origin)
                continue
            observed_here += self._handle_scene_item_update(
                kind, name, idblock, data_flags, baseline, scene_signals, now, origin,
                in_observe=in_observe, membership_dirty=membership_dirty,
            )
        if self._objects_may_have_vanished():
            self.detect_deleted_objects(now)
        if observed_here:
            self.note_human("view", now)

    def _objects_may_have_vanished(self):
        """O(1) gate for the deletion sweep (#74): a single delete still shrinks the table,
        so it is caught on this update (zero blind window, #56); a delete-then-add batch
        keeps the count and is caught by the throttled tick()'s detect_deleted_objects()."""
        counted = object_count()
        previous, self._object_count = self._object_count, counted
        return counted is None or previous is None or counted < previous

    def _remember_view_event(self, key, kind, name, now, evidence):
        if key not in self._view_events and len(self._view_events) >= MAX_VIEW_EVENTS:
            self._view_events.pop(next(iter(self._view_events)))
        self._view_events[key] = {
            "kind": kind,
            "name": name,
            "at": now,
            "evidence": dict(evidence),
        }

    def _record_edit(
        self, key, kind, name, idblock, now, origin, evidence, extra=None, members_override=None
    ):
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
        if extra:
            record.update(extra)
        if kind in ("object", "collection"):
            members = (
                list(members_override)
                if members_override is not None
                else (membership_names(kind, idblock) if idblock is not None else [])
            )
            if members:
                record["collections" if kind == "object" else "objects"] = members
        self._human_edits[key] = record
        return record

    def peek_human_edits(self):
        """Non-destructive snapshot of pending human-originated edits for pre-write checks."""
        return [dict(e) for e in self._human_edits.values() if e.get("origin") == "human"]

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

    def sync_after_agent(self):
        """Rebase view + object-existence baselines while agent suppression is still active."""
        self.seed_known_objects()
        self._scene_view_fp = scene_fingerprint()
        self._scene_fp_at = time.time()
        self.refresh_view_baselines(full=True)

    def _resync(self):
        """Drop the previous selection fingerprint after agent commands (avoids a false 'human' event)."""
        self._selection_fp = None
        self.sync_after_agent()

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
        return {
            "count": count,
            "names": names,
            "active": active,
            "mode": mode,
            "truncated": count > len(names),
        }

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
        fingerprint = (
            sel["count"],
            sel["active"],
            sel["mode"],
            None if sel["truncated"] else tuple(sel["names"]),
        )
        if self._selection_fp is not None and fingerprint != self._selection_fp:
            if not self._suppressed() and not self.agent_active(now):
                self.note_human("selection", now)
        self._selection_fp = fingerprint
        self._selection = sel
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
        """Unified activity snapshot."""
        now = time.time() if now is None else float(now)
        self.tick(now)
        depth = self.agent_depth
        if not include_current_command:
            depth = max(0, depth - 1)
        human = self.human_active(now)
        agent = depth > 0 or (now - self._last_agent_at) <= AGENT_ACTIVE_WINDOW_S
        state = "both" if (human and agent) else ("human" if human else ("agent" if agent else "idle"))
        human_idle = (
            None if self._last_human_at <= 0 else max(0, int(round((now - self._last_human_at) * 1000)))
        )
        agent_idle = (
            None if self._last_agent_at <= 0 else max(0, int(round((now - self._last_agent_at) * 1000)))
        )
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
            "windows_ms": {
                "human": int(HUMAN_ACTIVE_WINDOW_S * 1000),
                "agent": int(AGENT_ACTIVE_WINDOW_S * 1000),
            },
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
