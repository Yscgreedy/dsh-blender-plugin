# -*- coding: utf-8 -*-
"""Lightweight atomic mesh sandbox, L1-L4 guards & compact spatial diff (Issue #52 / #49).

Pure-logic validation, naming/collision planning, pluggable boolean solver
selection (seam for #24), L1-L4 pre-commit guards (aligned with #56/#33), and
~100-token compact spatial diff live here with zero ``bpy`` import at load time.
Blender-side commit / scratch evaluation helpers touch ``bpy`` only when called.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping, Sequence

Vec3 = tuple[float, float, float]
BBox = tuple[Vec3, Vec3]

SCRATCH_OBJECT_PREFIX = "_dsh_eval_scratch"
BOOLEAN_SOLVER_ORDER: tuple[str, ...] = ("manifold3d", "MANIFOLD", "EXACT")


class SandboxError(RuntimeError):
    """Structured fail-closed error raised by the mesh sandbox."""

    def __init__(self, code: str, message: str, detail: dict[str, Any] | None = None) -> None:
        self.code = code
        self.detail = detail or {}
        super().__init__(message)


class NameCollisionError(SandboxError):
    """Raised when an export name already exists in a different collection."""

    def __init__(self, name: str, existing_collection: str, target_collection: str) -> None:
        super().__init__(
            "name_collision",
            f"name_collision: object {name!r} already exists in collection "
            f"{existing_collection!r} (target={target_collection!r})",
            {
                "name": name,
                "existing_collection": existing_collection,
                "target_collection": target_collection,
            },
        )


@dataclass(frozen=True)
class MeshMetrics:
    """Compact mesh topology & spatial metrics for diffing and validation."""

    verts: int
    faces: int
    watertight: bool = True
    nonmanifold_edges: int = 0
    boundary_edges: int = 0
    degenerate_faces: int = 0
    inverted_normals: int = 0
    multi_shell_overlap: bool = False
    volume: float | None = None
    bbox: BBox | None = None
    has_nan_or_inf: bool = False


@dataclass(frozen=True)
class ValidationOutcome:
    """Simplified validation result (no strict enum): hard-block only NaN/Inf/empty."""

    ok: bool
    verdict: str  # "pass" | "degraded" | "fail"
    rolled_back: bool
    error_code: str | None = None
    warnings: tuple[str, ...] = ()


@dataclass(frozen=True)
class CommitPlanItem:
    name: str
    action: str  # "create" | "replace_in_place"
    target_collection: str


@dataclass(frozen=True)
class CommitPlan:
    items: tuple[CommitPlanItem, ...]
    stale_to_remove: tuple[str, ...] = ()


@dataclass(frozen=True)
class GuardContext:
    """Pre-commit context for L1-L4 change-level guards."""

    level: str = "L1"  # "L1" | "L2" | "L3" | "L4"
    target_objects: tuple[str, ...] = ()
    destructive: bool = False
    allow_destructive: bool = False
    dry_run: bool = False
    has_checkpoint: bool = False
    human_locked: frozenset[str] = field(default_factory=frozenset)
    human_modified: frozenset[str] = field(default_factory=frozenset)
    edit_mode_objects: frozenset[str] = field(default_factory=frozenset)


@dataclass(frozen=True)
class GuardDecision:
    allowed: bool
    code: str | None = None
    requires_checkpoint: bool = False
    dry_run_only: bool = False
    blocked_objects: tuple[str, ...] = ()
    message: str | None = None


# ─────────────────────────── Simplified Validation ───────────────────────────


def vertices_have_nan_or_inf(vertices: Sequence[Vec3]) -> bool:
    for v in vertices:
        if not (math.isfinite(v[0]) and math.isfinite(v[1]) and math.isfinite(v[2])):
            return True
    return False


def validate_mesh_metrics(metrics: MeshMetrics) -> ValidationOutcome:
    """Hard-block ONLY NaN/Inf vertices or empty meshes; emit WARN for all other issues."""
    if metrics.has_nan_or_inf:
        return ValidationOutcome(
            ok=False,
            verdict="fail",
            rolled_back=True,
            error_code="nan_or_inf_vertex",
            warnings=(),
        )
    if metrics.verts <= 0 or metrics.faces <= 0:
        return ValidationOutcome(
            ok=False,
            verdict="fail",
            rolled_back=True,
            error_code="empty_mesh",
            warnings=(),
        )
    warns: list[str] = []
    if not metrics.watertight or metrics.boundary_edges > 0:
        warns.append(f"WARN: open_boundary(boundary_edges={metrics.boundary_edges})")
    if metrics.nonmanifold_edges > 0:
        warns.append(f"WARN: nonmanifold(edges={metrics.nonmanifold_edges})")
    if metrics.degenerate_faces > 0:
        warns.append(f"WARN: degenerate_faces(count={metrics.degenerate_faces})")
    if metrics.inverted_normals > 0:
        warns.append(f"WARN: inverted_normals(count={metrics.inverted_normals})")
    if metrics.multi_shell_overlap:
        warns.append("WARN: multi_shell_overlap=true")
    verdict = "degraded" if warns else "pass"
    return ValidationOutcome(
        ok=True,
        verdict=verdict,
        rolled_back=False,
        warnings=tuple(warns),
    )


# ─────────────────────────── .001 Eradication & Naming ───────────────────────────


def deterministic_batch_names(prefix: str, count: int) -> list[str]:
    clean = prefix.strip().rstrip("_")
    if not clean:
        raise SandboxError("invalid_prefix", "batch export prefix must be non-empty")
    if count < 0:
        raise SandboxError("invalid_count", f"batch export count must be >= 0 (got {count})")
    return [f"{clean}_{i}" for i in range(count)]


def plan_commit_targets(
    export_names: Sequence[str],
    existing_object_collections: Mapping[str, str],
    target_collection: str,
    batch_prefixes: Mapping[str, int] | None = None,
) -> CommitPlan:
    """Plan zero-.001 commits: replace in place within collection, fail-fast cross-collection."""
    items: list[CommitPlanItem] = []
    seen: set[str] = set()
    for name in export_names:
        if name in seen:
            raise SandboxError("duplicate_export_name", f"duplicate export name {name!r} in commit")
        seen.add(name)
        existing_col = existing_object_collections.get(name)
        if existing_col is None:
            items.append(CommitPlanItem(name=name, action="create", target_collection=target_collection))
        elif existing_col == target_collection:
            items.append(
                CommitPlanItem(name=name, action="replace_in_place", target_collection=target_collection)
            )
        else:
            raise NameCollisionError(name, existing_col, target_collection)

    stale: list[str] = []
    if batch_prefixes:
        for prefix, count in batch_prefixes.items():
            clean = prefix.strip().rstrip("_") + "_"
            keep = set(deterministic_batch_names(prefix, count))
            for obj_name, obj_col in sorted(existing_object_collections.items()):
                if obj_col != target_collection:
                    continue
                if obj_name.startswith(clean) and obj_name[len(clean) :].isdigit() and obj_name not in keep:
                    stale.append(obj_name)
    return CommitPlan(items=tuple(items), stale_to_remove=tuple(stale))


# ─────────────────────────── Pluggable Boolean Solver (#24 Seam) ───────────────────────────


BooleanSolverFn = Callable[[Any, Any, str], Any]
_BOOLEAN_BACKENDS: dict[str, BooleanSolverFn] = {}


def register_boolean_backend(name: str, fn: BooleanSolverFn) -> None:
    if name.upper() == "FAST":
        raise SandboxError("forbidden_solver", "FAST boolean solver is prohibited (no silent fallback)")
    _BOOLEAN_BACKENDS[name] = fn


def unregister_boolean_backend(name: str) -> None:
    _BOOLEAN_BACKENDS.pop(name, None)


def select_boolean_solver(
    available_native: Sequence[str] = ("MANIFOLD", "EXACT"),
    preferred: str | None = None,
) -> str:
    """Resolve boolean solver: manifold3d -> MANIFOLD -> EXACT; NEVER silently fall back to FAST."""
    if preferred is not None:
        if preferred.upper() == "FAST":
            raise SandboxError("forbidden_solver", "FAST boolean solver is prohibited")
        if preferred in _BOOLEAN_BACKENDS or preferred in available_native:
            return preferred
        raise SandboxError(
            "missing_boolean_solver",
            f"preferred boolean solver {preferred!r} is unavailable",
            {"preferred": preferred, "available_native": list(available_native)},
        )
    if "manifold3d" in _BOOLEAN_BACKENDS:
        return "manifold3d"
    native_set = {s.upper() for s in available_native}
    for cand in ("MANIFOLD", "EXACT"):
        if cand in native_set:
            return cand
    raise SandboxError(
        "missing_boolean_solver",
        "no safe boolean solver available (manifold3d/MANIFOLD/EXACT); refusing FAST fallback",
    )


# ─────────────────────────── L1-L4 Change-Level Guards ───────────────────────────


def evaluate_change_guard(ctx: GuardContext) -> GuardDecision:
    """Enforce L1-L4 pre-commit safety rules (L4 human lock/edit always wins)."""
    targets = set(ctx.target_objects)
    locked = sorted(targets & set(ctx.human_locked))
    if locked:
        return GuardDecision(
            allowed=False,
            code="human_locked",
            blocked_objects=tuple(locked),
            message=f"L4 guard blocked write to human_locked objects: {locked}",
        )
    editing = sorted(targets & set(ctx.edit_mode_objects))
    if editing:
        return GuardDecision(
            allowed=False,
            code="human_edit_mode",
            blocked_objects=tuple(editing),
            message=f"L4 guard blocked write to objects in EDIT mode: {editing}",
        )
    modified = sorted(targets & set(ctx.human_modified))
    if modified:
        return GuardDecision(
            allowed=False,
            code="human_modified",
            blocked_objects=tuple(modified),
            message=f"L4 guard blocked write to human_modified objects: {modified}",
        )
    if ctx.destructive or ctx.level == "L3":
        if ctx.dry_run:
            return GuardDecision(allowed=True, dry_run_only=True, message="L3 dry_run preview allowed")
        if not ctx.allow_destructive:
            return GuardDecision(
                allowed=False,
                code="destructive_confirmation_required",
                message="L3 destructive operation requires allow_destructive=True or dry_run=True",
            )
    if ctx.level == "L2" and not ctx.has_checkpoint:
        return GuardDecision(
            allowed=True,
            requires_checkpoint=True,
            message="L2 structural change requires automatic blender_tx/scoped checkpoint",
        )
    return GuardDecision(allowed=True)


# ─────────────────────────── Compact ~100-Token Spatial Diff ───────────────────────────


def _fmt_bbox(bbox: BBox | None) -> str:
    if bbox is None:
        return "-"
    lo, hi = bbox
    dx = hi[0] - lo[0]
    dy = hi[1] - lo[1]
    dz = hi[2] - lo[2]
    return f"[{dx:.3g}x{dy:.3g}x{dz:.3g}]"


def format_compact_diff(
    name: str,
    after: MeshMetrics,
    before: MeshMetrics | None = None,
    warnings: Sequence[str] = (),
) -> dict[str, Any]:
    """Build a compact (~100 token) spatial & topological diff aligned with 3-state verdict."""
    outcome = validate_mesh_metrics(after)
    all_warns = list(outcome.warnings)
    for w in warnings:
        if w not in all_warns:
            all_warns.append(w)
    verdict = "fail" if not outcome.ok else ("degraded" if all_warns else "pass")
    dv = after.verts - before.verts if before is not None else after.verts
    df = after.faces - before.faces if before is not None else after.faces
    vol_str = f"{after.volume:.4g}" if after.volume is not None else "-"
    wt_flag = "Y" if after.watertight and after.boundary_edges == 0 else "N"
    summary = (
        f"{name}: V={after.verts}({dv:+d}) F={after.faces}({df:+d}) "
        f"WT={wt_flag} NM={after.nonmanifold_edges} vol={vol_str} bbox={_fmt_bbox(after.bbox)}"
    )
    if all_warns:
        summary += " | " + "; ".join(all_warns[:4])
    return {
        "name": name,
        "ok": outcome.ok,
        "verdict": verdict,
        "rolled_back": outcome.rolled_back,
        "error_code": outcome.error_code,
        "summary": summary,
        "metrics": {
            "V": after.verts,
            "F": after.faces,
            "dV": dv,
            "dF": df,
            "WT": wt_flag == "Y",
            "NM": after.nonmanifold_edges,
            "vol": after.volume,
            "bbox": after.bbox,
        },
        "warnings": all_warns,
    }


# ─────────────────────────── Blender Runtime Helpers ───────────────────────────


def push_gui_undo(bpy_mod: Any, message: str = "DSH: sandbox commit") -> bool:
    """Push one Blender undo step in GUI mode; strict no-op in headless/background mode."""
    try:
        app = getattr(bpy_mod, "app", None)
        if getattr(app, "background", True):
            return False
        ops = getattr(bpy_mod, "ops", None)
        ed = getattr(ops, "ed", None) if ops is not None else None
        undo_push = getattr(ed, "undo_push", None) if ed is not None else None
        if not callable(undo_push):
            return False
        undo_push(message=str(message or "DSH: sandbox commit")[:120])
        return True
    except Exception:
        return False


def _describe_exc(exc: BaseException) -> str:
    """回执里的异常摘要（RNA 报错文案可能很长，截断到可读长度）。"""
    return f"{type(exc).__name__}: {str(exc)[:160]}"


def _is_internal_id_key(key: Any) -> bool:
    """mesh.keys() 里的内部键：_RNA_UI 这类以 "_" 开头的 RNA 元数据，不是用户数据，替换 data 时不该搬。"""
    return str(key).startswith("_")


def _preserve_mesh_state(old_mesh: Any, new_mesh: Any, warnings: list[dict[str, Any]]) -> dict[str, Any]:
    """把 old_mesh 的材质槽与非内部自定义属性搬到 new_mesh；搬不动的进 warnings，绝不静默丢。"""
    slots: list[Any] = []
    try:
        slots = list(getattr(old_mesh, "materials", None) or [])
    except Exception as exc:
        warnings.append({"code": "materials_unreadable", "error": _describe_exc(exc)})
    copied_slots = 0
    for slot, material in enumerate(slots):
        try:
            new_mesh.materials.append(material)
            copied_slots += 1
        except Exception as exc:
            warnings.append(
                {"code": "material_slot_copy_failed", "slot": slot, "error": _describe_exc(exc)}
            )
    keys: list[Any] = []
    try:
        keys = list(old_mesh.keys())
    except Exception as exc:
        warnings.append({"code": "custom_props_unreadable", "error": _describe_exc(exc)})
    copied_keys: list[str] = []
    skipped_keys: list[str] = []
    for key in keys:
        if _is_internal_id_key(key):
            skipped_keys.append(str(key))
            continue
        try:
            new_mesh[key] = old_mesh[key]
            copied_keys.append(str(key))
        except Exception as exc:
            warnings.append({"code": "custom_prop_copy_failed", "key": str(key), "error": _describe_exc(exc)})
    return {"material_slots": copied_slots, "custom_properties": copied_keys, "skipped_keys": skipped_keys}


def _commit_guards(existing_obj: Any, old_mesh: Any, warnings: list[dict[str, Any]]) -> dict[str, Any]:
    """这一刀会丢、又不该静默丢的插件状态：Shape Keys 与未应用的修改器。"""
    shape_keys = getattr(old_mesh, "shape_keys", None) is not None
    if shape_keys:
        warnings.append({
            "code": "shape_keys_not_carried",
            "message": "old_mesh 带 Shape Keys：新的 bmesh 结果没有对应 key block，形态键不会跟着走",
            "fix": "先把形态键 apply/bake 进基础网格再 commit；已覆盖的走 blender_tx 回滚",
        })
    modifiers: list[str] = []
    try:
        modifiers = [str(getattr(mod, "name", mod)) for mod in (getattr(existing_obj, "modifiers", None) or [])]
    except Exception as exc:
        warnings.append({"code": "modifiers_unreadable", "error": _describe_exc(exc)})
    if modifiers:
        warnings.append({
            "code": "unapplied_modifiers",
            "message": "existing_obj 上还有未应用的修改器：它们会作用在新网格上（这里不替你 apply，也不静默丢）",
            "modifiers": modifiers,
            "fix": "先 apply_mods(objects=[...]) 再 commit，或确认修改器栈本来就该留着",
        })
    return {"shape_keys": shape_keys, "unapplied_modifiers": modifiers}


def _fill_receipt(
    receipt: dict[str, Any] | None,
    action: str,
    obj: Any,
    preserved: dict[str, Any],
    guards: dict[str, Any],
    warnings: list[dict[str, Any]],
    reclaimed: list[str],
) -> None:
    """把这次提交的可读回执写进调用方给的 dict（不传就什么都不做）。"""
    if receipt is None:
        return
    receipt.update({
        "ok": True,
        "verdict": "degraded" if warnings else "pass",
        "degraded": bool(warnings),
        "action": action,
        "object": str(getattr(obj, "name", "")),
        "mesh": str(getattr(getattr(obj, "data", None), "name", "")),
        "preserved": preserved,
        "guards": guards,
        "warnings": warnings,
        "reclaimed": reclaimed,
        "rolled_back": False,
        "note": "只回收被替换下来的 old_mesh（users==0 时）；严禁全局 orphans_purge（会误清别人的孤儿）",
    })


def commit_bmesh_in_place(
    bpy_mod: Any,
    bm: Any,
    name: str,
    collection: Any,
    existing_obj: Any | None = None,
    push_undo: bool = True,
    undo_message: str | None = None,
    receipt: dict[str, Any] | None = None,
) -> Any:
    """Commit a bmesh into Blender with zero .001/.002 leakage and orphan cleanup.

    原地替换（给了 existing_obj）时先保住旧网格的插件状态再换 data：材质槽与 mesh 级自定义
    属性（跳过 _RNA_UI 这类内部键）搬到新网格；Shape Keys 与未应用的修改器搬不过去，会在回执里
    给结构化告警（verdict=degraded），不静默丢。receipt 传一个 dict 就能拿到这次提交的读数。
    **不做全局 orphans_purge**：只回收自己刚替换下来的 old_mesh，且仅在没人再引用它时。
    """
    new_mesh = bpy_mod.data.meshes.new(name + "_dsh_tmp")
    bm.to_mesh(new_mesh)
    new_mesh.update()
    if existing_obj is not None:
        old_mesh = existing_obj.data
        warnings: list[dict[str, Any]] = []
        preserved: dict[str, Any] = {"material_slots": 0, "custom_properties": [], "skipped_keys": []}
        guards: dict[str, Any] = {"shape_keys": False, "unapplied_modifiers": []}
        if old_mesh is not None and old_mesh is not new_mesh:
            preserved = _preserve_mesh_state(old_mesh, new_mesh, warnings)
            guards = _commit_guards(existing_obj, old_mesh, warnings)
        existing_obj.data = new_mesh
        reclaimed: list[str] = []
        if old_mesh is not None and old_mesh is not new_mesh and getattr(old_mesh, "users", 0) == 0:
            bpy_mod.data.meshes.remove(old_mesh)
            reclaimed.append(str(existing_obj.name))
        # 先回收 old_mesh 再改名：旧 mesh 还占着 Chassis 这个名字时改名会被 Blender
        # 自动挂上 .001/.002，且随 old_mesh 删除后残留在新 mesh 上（重复提交交替出现）。
        new_mesh.name = existing_obj.name
        if push_undo:
            push_gui_undo(bpy_mod, undo_message or f"DSH: {existing_obj.name}")
        _fill_receipt(receipt, "replace_in_place", existing_obj, preserved, guards, warnings, reclaimed)
        return existing_obj
    obj = bpy_mod.data.objects.new(name, new_mesh)
    new_mesh.name = obj.name
    collection.objects.link(obj)
    if push_undo:
        push_gui_undo(bpy_mod, undo_message or f"DSH: {name}")
    _fill_receipt(
        receipt,
        "create",
        obj,
        {"material_slots": 0, "custom_properties": [], "skipped_keys": []},
        {"shape_keys": False, "unapplied_modifiers": []},
        [],
        [],
    )
    return obj


def eval_modifier_in_scratch(
    bpy_mod: Any,
    source_mesh: Any,
    configure_fn: Callable[[Any], None],
) -> Any:
    """Evaluate a modifier in a short-lived ``_dsh_eval_scratch`` object with guaranteed cleanup."""
    scratch_mesh = source_mesh.copy()
    scratch_obj = bpy_mod.data.objects.new(SCRATCH_OBJECT_PREFIX, scratch_mesh)
    bpy_mod.context.scene.collection.objects.link(scratch_obj)
    try:
        configure_fn(scratch_obj)
        depsgraph = bpy_mod.context.evaluated_depsgraph_get()
        eval_obj = scratch_obj.evaluated_get(depsgraph)
        result_mesh = bpy_mod.data.meshes.new_from_object(eval_obj)
        return result_mesh
    finally:
        try:
            bpy_mod.data.objects.remove(scratch_obj, do_unlink=True)
        finally:
            if getattr(scratch_mesh, "users", 0) == 0:
                bpy_mod.data.meshes.remove(scratch_mesh)
