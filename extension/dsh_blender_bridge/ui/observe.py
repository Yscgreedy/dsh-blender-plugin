"""Safe Observe Mode: isolated _DSH_Observe ViewLayer, hotkey guard, and quick takeover."""

from __future__ import annotations

from typing import Any

import bpy

from ..protocol import redraw_view3d_panels
from ..recorders.activity import get_activity_tracker

OBSERVE_VIEW_LAYER_NAME = "_DSH_Observe"

# (key_type, ctrl, oskey, label) — intercepted in 3D View only when observe mode is active.
OBSERVE_BLOCKED_KEYS = (
    ("G", False, False, "G（移动）"),
    ("R", False, False, "R（旋转）"),
    ("S", False, False, "S（缩放）"),
    ("X", False, False, "X（删除）"),
    ("DEL", False, False, "Delete（删除）"),
    ("TAB", False, False, "Tab（切换编辑模式）"),
    ("Z", True, False, "Ctrl+Z（撤销）"),
    ("Z", False, True, "Cmd+Z（撤销）"),
)

_addon_keymaps: list[tuple[Any, Any]] = []
_header_registered = False


def is_observe_mode(scene=None) -> bool:
    """Return True when Safe Observe Mode is enabled on the active scene."""
    target = scene if scene is not None else getattr(bpy.context, "scene", None)
    return bool(getattr(target, "dshbb_observe_mode", False))


def _find_view_layer(view_layers, name: str):
    if view_layers is None or not name:
        return None
    getter = getattr(view_layers, "get", None)
    if callable(getter):
        try:
            found = getter(name)
            if found is not None:
                return found
        except Exception:
            pass
    try:
        for layer in view_layers:
            if getattr(layer, "name", "") == name:
                return layer
    except Exception:
        pass
    return None


def _copy_layer_visibility(src_lc, dst_lc, depth: int = 0) -> None:
    """Recursively mirror exclude/hide_viewport from source to _DSH_Observe."""
    if src_lc is None or dst_lc is None or depth > 32:
        return
    try:
        dst_lc.exclude = bool(getattr(src_lc, "exclude", False))
    except Exception:
        pass
    try:
        dst_lc.hide_viewport = bool(getattr(src_lc, "hide_viewport", False))
    except Exception:
        pass
    src_children = getattr(src_lc, "children", None) or ()
    dst_children = getattr(dst_lc, "children", None) or ()
    dst_by_name = {
        getattr(getattr(child, "collection", None), "name", getattr(child, "name", "")): child
        for child in dst_children
    }
    for src_child in src_children:
        key = getattr(getattr(src_child, "collection", None), "name", getattr(src_child, "name", ""))
        dst_child = dst_by_name.get(key)
        if dst_child is not None:
            _copy_layer_visibility(src_child, dst_child, depth + 1)


def _resync_activity_baselines() -> None:
    try:
        get_activity_tracker().refresh_view_baselines(full=True)
    except Exception:
        pass


def enter_observe_mode(context) -> bool:
    """Create/switch to _DSH_Observe ViewLayer without mutating the original layer."""
    scene = getattr(context, "scene", None)
    window = getattr(context, "window", None)
    if scene is None:
        return False
    view_layers = getattr(scene, "view_layers", None)
    if view_layers is None:
        return False
    cur_vl = getattr(window, "view_layer", None) or getattr(context, "view_layer", None)
    cur_name = str(getattr(cur_vl, "name", "") or "")
    if cur_vl is not None and cur_name and cur_name != OBSERVE_VIEW_LAYER_NAME:
        scene.dshbb_observe_prev_layer = cur_name
    obs_layer = _find_view_layer(view_layers, OBSERVE_VIEW_LAYER_NAME)
    if obs_layer is None:
        obs_layer = view_layers.new(OBSERVE_VIEW_LAYER_NAME)
    if cur_vl is not None and cur_name != OBSERVE_VIEW_LAYER_NAME:
        _copy_layer_visibility(
            getattr(cur_vl, "layer_collection", None),
            getattr(obs_layer, "layer_collection", None),
        )
    # Set flag before switching active view_layer so depsgraph listeners see observe mode.
    scene.dshbb_observe_mode = True
    if window is not None and obs_layer is not None:
        window.view_layer = obs_layer
    _resync_activity_baselines()
    redraw_view3d_panels()
    return True


def _pick_restore_layer(view_layers, prev_name: str):
    if prev_name and prev_name != OBSERVE_VIEW_LAYER_NAME:
        target = _find_view_layer(view_layers, prev_name)
        if target is not None:
            return target
    try:
        for layer in view_layers:
            if getattr(layer, "name", "") != OBSERVE_VIEW_LAYER_NAME:
                return layer
    except Exception:
        pass
    return None


def exit_observe_mode(context, remove_layer: bool = True) -> bool:
    """Restore previous ViewLayer, clear observe flags, and clean up _DSH_Observe."""
    scene = getattr(context, "scene", None)
    window = getattr(context, "window", None)
    if scene is None:
        return False
    view_layers = getattr(scene, "view_layers", None)
    prev_name = str(getattr(scene, "dshbb_observe_prev_layer", "") or "")
    target = _pick_restore_layer(view_layers, prev_name) if view_layers is not None else None
    if window is not None and target is not None:
        window.view_layer = target
    scene.dshbb_observe_mode = False
    scene.dshbb_observe_prev_layer = ""
    if remove_layer and view_layers is not None:
        obs_layer = _find_view_layer(view_layers, OBSERVE_VIEW_LAYER_NAME)
        active_vl = getattr(window, "view_layer", None) if window is not None else None
        try:
            layer_count = len(view_layers)
        except Exception:
            layer_count = 0
        if obs_layer is not None and layer_count > 1 and active_vl is not obs_layer:
            try:
                view_layers.remove(obs_layer)
            except Exception:
                pass
    _resync_activity_baselines()
    redraw_view3d_panels()
    return True


def register_observe_keymaps():
    """Bind 3D View edit hotkeys to the poll-gated observe blocker."""
    unregister_observe_keymaps()
    wm = getattr(bpy.context, "window_manager", None)
    kc = getattr(wm, "keyconfigs", None)
    addon_kc = getattr(kc, "addon", None)
    if addon_kc is None:
        return []
    km = addon_kc.keymaps.new(name="3D View", space_type="VIEW_3D")
    for key_type, ctrl, oskey, label in OBSERVE_BLOCKED_KEYS:
        try:
            kmi = km.keymap_items.new(
                "dshbb.observe_block_edit",
                type=key_type,
                value="PRESS",
                ctrl=ctrl,
                oskey=oskey,
                head=True,
            )
        except TypeError:
            kmi = km.keymap_items.new(
                "dshbb.observe_block_edit",
                type=key_type,
                value="PRESS",
                ctrl=ctrl,
                oskey=oskey,
            )
        try:
            kmi.properties.key_label = label
        except Exception:
            pass
        _addon_keymaps.append((km, kmi))
    return list(_addon_keymaps)


def unregister_observe_keymaps() -> None:
    """Remove all addon keymap items registered for observe mode."""
    for km, kmi in reversed(_addon_keymaps):
        try:
            km.keymap_items.remove(kmi)
        except Exception:
            pass
    _addon_keymaps.clear()


def draw_observe_header(self, context) -> None:
    """Draw compact Safe Observe toggle or active status bar in VIEW3D_HT_header."""
    layout = getattr(self, "layout", None)
    if layout is None:
        return
    scene = getattr(context, "scene", None)
    row = layout.row(align=True)
    if not is_observe_mode(scene):
        row.operator("dshbb.toggle_observe_mode", text="安全观察", icon="HIDE_OFF")
        return
    row.alert = True
    row.label(text="安全观察中", icon="HIDE_OFF")
    row.operator("dshbb.send_selection_to_dsh", text="发送选中给 AI", icon="EXPORT")
    row.operator("dshbb.observe_takeover", text="暂停 AI 并接管", icon="PAUSE")
    row.operator("dshbb.toggle_observe_mode", text="退出观察", icon="X")


def register_observe_header() -> None:
    """Append draw_observe_header to VIEW3D_HT_header once."""
    global _header_registered
    header_cls = getattr(bpy.types, "VIEW3D_HT_header", None)
    if header_cls is None or _header_registered:
        return
    header_cls.append(draw_observe_header)
    _header_registered = True


def unregister_observe_header() -> None:
    """Remove draw_observe_header from VIEW3D_HT_header."""
    global _header_registered
    header_cls = getattr(bpy.types, "VIEW3D_HT_header", None)
    if header_cls is not None and _header_registered:
        try:
            header_cls.remove(draw_observe_header)
        except Exception:
            pass
    _header_registered = False


def cleanup_observe_on_unregister() -> None:
    """Safely exit observe mode and strip header/keymaps on addon unregister."""
    try:
        if is_observe_mode():
            exit_observe_mode(bpy.context, remove_layer=True)
    except Exception:
        pass
    unregister_observe_header()
    unregister_observe_keymaps()


class DSHBB_OT_ToggleObserveMode(bpy.types.Operator):
    """切换 AI 安全观察模式（专属 _DSH_Observe 视图层 + 快捷键拦截）"""

    bl_idname = "dshbb.toggle_observe_mode"
    bl_label = "安全观察模式"
    bl_description = "切换到独立 _DSH_Observe 视图层安全看模（隐藏/孤立仅影响本视图层，拦截误编辑快捷键）"

    def execute(self, context):
        if is_observe_mode(getattr(context, "scene", None)):
            exit_observe_mode(context, remove_layer=True)
            self.report({"INFO"}, "已退出安全观察模式并切回原视图层")
        else:
            if not enter_observe_mode(context):
                self.report({"WARNING"}, "无法进入安全观察模式：缺少场景或视图层")
                return {"CANCELLED"}
            self.report({"INFO"}, "已进入安全观察模式（_DSH_Observe）：可安全看模并拦截误编辑快捷键")
        return {"FINISHED"}


class DSHBB_OT_ObserveTakeover(bpy.types.Operator):
    """退出安全观察模式并暂停 AI，一键接管编辑"""

    bl_idname = "dshbb.observe_takeover"
    bl_label = "暂停 AI 并接管编辑"
    bl_description = "退出安全观察模式、切回原视图层并暂停 AI 写入，恢复全部编辑快捷键"

    def execute(self, context):
        scene = getattr(context, "scene", None)
        if is_observe_mode(scene):
            exit_observe_mode(context, remove_layer=True)
        if scene is not None:
            scene.dshbb_ai_paused = True
        redraw_view3d_panels()
        self.report({"WARNING"}, "已退出安全观察并暂停 AI，现在可安全编辑；改完后点「继续 AI 操作」恢复")
        return {"FINISHED"}


class DSHBB_OT_ObserveBlockEdit(bpy.types.Operator):
    """在安全观察模式下拦截 3D 视口误编辑快捷键"""

    bl_idname = "dshbb.observe_block_edit"
    bl_label = "安全观察模式拦截编辑"
    bl_description = "在安全观察模式下拦截误触的 3D 视口编辑快捷键"

    key_label: bpy.props.StringProperty(default="")  # type: ignore[valid-type]

    @classmethod
    def poll(cls, context):
        return is_observe_mode(getattr(context, "scene", None))

    def execute(self, context):
        label = str(getattr(self, "key_label", "") or "")
        if label:
            msg = f"当前在安全观察模式（已拦截 {label}），如需编辑请点「暂停 AI 并接管」"
        else:
            msg = "当前在安全观察模式，如需编辑请点「暂停 AI 并接管」"
        self.report({"INFO"}, msg)
        return {"CANCELLED"}


OBSERVE_OPERATOR_CLASSES = (
    DSHBB_OT_ToggleObserveMode,
    DSHBB_OT_ObserveTakeover,
    DSHBB_OT_ObserveBlockEdit,
)
