# -*- coding: utf-8 -*-
"""Pure-logic semantic topology selectors & bmesh lineage adapter (Issue #52 / #49).

Zero ``bpy`` / ``bmesh`` dependency at import time so every predicate can be
unit-tested directly with ``pytest`` and type-checked by ``pyright``.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Sequence

Vec3 = tuple[float, float, float]

TAG_LAYER_NAME = "dsh_face_tag"
OP_LAYER_NAME = "dsh_op_id"

_DIR_MAP: dict[str, Vec3] = {
    "top": (0.0, 0.0, 1.0),
    "bottom": (0.0, 0.0, -1.0),
    "front": (0.0, -1.0, 0.0),
    "back": (0.0, 1.0, 0.0),
    "left": (-1.0, 0.0, 0.0),
    "right": (1.0, 0.0, 0.0),
}

_EXTREME_MAP: dict[str, tuple[int, bool]] = {
    "max_x": (0, True),
    "min_x": (0, False),
    "max_y": (1, True),
    "min_y": (1, False),
    "max_z": (2, True),
    "min_z": (2, False),
}

_AXIS_CMP_RE = re.compile(r"^([xyzXYZ])\s*(>=|<=|>|<)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$")
_SHARP_RE = re.compile(r"^sharp(?::(\d+(?:\.\d+)?))?$")


class EmptySelectionError(ValueError):
    """Raised when ``strict_nonempty=True`` and a semantic selector matches 0 elements."""

    def __init__(self, selector: Any, kind: str) -> None:
        self.selector = selector
        self.kind = kind
        super().__init__(f"empty_{kind}_selection: selector {selector!r} matched 0 {kind}")


@dataclass(frozen=True)
class FaceRecord:
    """Pure-logic snapshot of a mesh face."""

    index: int
    normal: Vec3
    center: Vec3
    area: float = 0.0
    tag: str | None = None
    op_id: str | None = None
    selected: bool = False


@dataclass(frozen=True)
class EdgeRecord:
    """Pure-logic snapshot of a mesh edge."""

    index: int
    v0: Vec3
    v1: Vec3
    face_indices: tuple[int, ...] = ()
    dihedral_deg: float | None = None
    is_boundary: bool = False
    selected: bool = False
    #: Blender 的「标记锐边」标志位（edge.smooth is False）。**不等于**二面角判据：
    #: poke 出来的端面辐条 dihedral==0 但 smooth 仍为 True，旧 {by:"sharp"} 只认这个位。
    smooth: bool = True

    @property
    def midpoint(self) -> Vec3:
        return (
            0.5 * (self.v0[0] + self.v1[0]),
            0.5 * (self.v0[1] + self.v1[1]),
            0.5 * (self.v0[2] + self.v1[2]),
        )

    @property
    def direction(self) -> Vec3:
        dx = self.v1[0] - self.v0[0]
        dy = self.v1[1] - self.v0[1]
        dz = self.v1[2] - self.v0[2]
        length = math.sqrt(dx * dx + dy * dy + dz * dz)
        if length <= 1e-12:
            return (0.0, 0.0, 0.0)
        return (dx / length, dy / length, dz / length)


@dataclass(frozen=True)
class SelectionResult:
    """Structured selection outcome; never silently ignores 0-hit selectors."""

    kind: str
    indices: tuple[int, ...]
    selector: Any
    empty: bool = False
    warning: str | None = None


@dataclass(frozen=True)
class And:
    items: tuple[Any, ...] = field(default_factory=tuple)

    def __init__(self, *items: Any) -> None:
        object.__setattr__(self, "items", tuple(items))


@dataclass(frozen=True)
class Or:
    items: tuple[Any, ...] = field(default_factory=tuple)

    def __init__(self, *items: Any) -> None:
        object.__setattr__(self, "items", tuple(items))


@dataclass(frozen=True)
class Not:
    item: Any


@dataclass(frozen=True)
class OnFaces:
    face_selector: Any


@dataclass(frozen=True)
class Between:
    face_a: Any
    face_b: Any


def _dot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _normalize(v: Vec3) -> Vec3:
    length = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
    if length <= 1e-12:
        return (0.0, 0.0, 0.0)
    return (v[0] / length, v[1] / length, v[2] / length)


def _compare(val: float, op: str, threshold: float) -> bool:
    if op == ">":
        return val > threshold
    if op == ">=":
        return val >= threshold
    if op == "<":
        return val < threshold
    return val <= threshold


def _eval_face_string(
    token: str,
    faces: Sequence[FaceRecord],
    cos_tol: float,
    eps: float,
) -> set[int]:
    key = token.strip()
    low = key.lower()
    if low == "all":
        return {f.index for f in faces}
    if low == "sides":
        return {f.index for f in faces if abs(_normalize(f.normal)[2]) < cos_tol}
    if low in _DIR_MAP:
        target = _DIR_MAP[low]
        return {f.index for f in faces if _dot(_normalize(f.normal), target) >= cos_tol}
    if low in _EXTREME_MAP:
        if not faces:
            return set()
        axis_idx, is_max = _EXTREME_MAP[low]
        vals = [f.center[axis_idx] for f in faces]
        extreme = max(vals) if is_max else min(vals)
        return {f.index for f in faces if abs(f.center[axis_idx] - extreme) <= eps}
    if low.startswith("tag:"):
        want = key[4:].strip()
        return {f.index for f in faces if f.tag == want}
    if low.startswith("op:"):
        want = key[3:].strip()
        return {f.index for f in faces if f.op_id == want}
    m = _AXIS_CMP_RE.match(key)
    if m:
        axis_idx = {"x": 0, "y": 1, "z": 2}[m.group(1).lower()]
        op = m.group(2)
        threshold = float(m.group(3))
        return {f.index for f in faces if _compare(f.center[axis_idx], op, threshold)}
    raise ValueError(f"unknown_face_selector: {token!r}")


def _eval_face_expr(
    selector: Any,
    faces: Sequence[FaceRecord],
    cos_tol: float,
    eps: float,
) -> set[int]:
    all_ids = {f.index for f in faces}
    if selector is None:
        return all_ids
    if isinstance(selector, str):
        return _eval_face_string(selector, faces, cos_tol, eps)
    if isinstance(selector, And):
        acc = set(all_ids)
        for sub in selector.items:
            acc &= _eval_face_expr(sub, faces, cos_tol, eps)
        return acc
    if isinstance(selector, Or):
        acc: set[int] = set()
        for sub in selector.items:
            acc |= _eval_face_expr(sub, faces, cos_tol, eps)
        return acc
    if isinstance(selector, Not):
        return all_ids - _eval_face_expr(selector.item, faces, cos_tol, eps)
    if isinstance(selector, dict):
        if "and" in selector:
            return _eval_face_expr(And(*selector["and"]), faces, cos_tol, eps)
        if "or" in selector:
            return _eval_face_expr(Or(*selector["or"]), faces, cos_tol, eps)
        if "not" in selector:
            return _eval_face_expr(Not(selector["not"]), faces, cos_tol, eps)
        if "by" in selector:
            return _eval_legacy_face_dict(selector, faces, cos_tol)
    if isinstance(selector, (list, tuple)):
        wanted = {int(i) for i in selector}
        return all_ids & wanted
    if callable(selector):
        return {f.index for f in faces if bool(selector(f))}
    raise ValueError(f"unsupported_face_selector: {selector!r}")


def _eval_legacy_face_dict(
    spec: dict[str, Any],
    faces: Sequence[FaceRecord],
    cos_tol: float,
) -> set[int]:
    """Bridge geo_impl/topo.py {by: all|index|normal|area} specs onto selectors.py.

    normal 分支的阈值优先级（自上而下，命中即止）:

      1. dot_min —— geo_impl/topo.py 的 pick_spec 始终注入（默认 0.9），这是现行口径；
      2. angle_deg —— 旧字段，只为已有调用点保留：cos(radians(angle_deg))；
      3. cos_tol —— 调用方兜底的抽象阈值（不是角度）。

    两个字段都给时 dot_min 说了算（angle_deg 被忽略，不叠加、也不取更严格的那个）。
    """
    by = str(spec.get("by", "all")).strip().lower()
    if by == "all":
        return {f.index for f in faces}
    if by == "index":
        wanted = {int(i) for i in (spec.get("index") or [])}
        return {f.index for f in faces if f.index in wanted}
    if by == "normal":
        raw_axis = spec.get("axis", (0.0, 0.0, 1.0))
        axis = _normalize((float(raw_axis[0]), float(raw_axis[1]), float(raw_axis[2])))
        if spec.get("dot_min") is not None:
            thr = float(spec["dot_min"])
        elif spec.get("angle_deg") is not None:
            thr = math.cos(math.radians(float(spec["angle_deg"])))
        else:
            thr = cos_tol
        return {f.index for f in faces if _dot(_normalize(f.normal), axis) >= thr}
    if by == "area":
        lo = spec.get("min_area")
        hi = spec.get("max_area")
        return {
            f.index
            for f in faces
            if (lo is None or f.area >= float(lo)) and (hi is None or f.area <= float(hi))
        }
    raise ValueError(f"unknown_face_dict_selector: {by!r}")


def select_faces(
    faces: Sequence[FaceRecord],
    selector: Any,
    *,
    cos_tol: float = 0.70710678,
    eps: float = 1e-4,
    only_selected: bool = False,
    strict_nonempty: bool = False,
) -> SelectionResult:
    """Evaluate a semantic face selector against pure-logic ``FaceRecord`` items."""
    pool = [f for f in faces if f.selected] if only_selected else list(faces)
    matched = sorted(_eval_face_expr(selector, pool, cos_tol, eps))
    if not matched:
        if strict_nonempty:
            raise EmptySelectionError(selector, "faces")
        return SelectionResult(
            kind="faces",
            indices=(),
            selector=selector,
            empty=True,
            warning=f"WARN: face selector {selector!r} matched 0 faces",
        )
    return SelectionResult(kind="faces", indices=tuple(matched), selector=selector)


def _edge_is_sharp(edge: EdgeRecord, min_deg: float) -> bool:
    if edge.dihedral_deg is None:
        return edge.is_boundary
    return edge.dihedral_deg >= min_deg


def _eval_legacy_edge_dict(spec: dict[str, Any], edges: Sequence[EdgeRecord]) -> set[int]:
    """Bridge geo_impl/topo.py {by: all|index|boundary|sharp|axis} edge specs onto selectors.py.

    sharp 必须保留 topo.py 的旧语义: 判的是 Blender 的「标记锐边」标志位
    (edge.smooth is False)，**不是** _edge_is_sharp 的二面角 >= 阈值。两者在 poke 出来的
    端面辐条上结论相反: 辐条 dihedral==0（同面）但 smooth 仍为 True —— 用二面角判据会把
    它们当锐边吞掉，现有调用点的结果就悄悄变了。

    ring 不在这里: 边环要从种子边沿四边形走（topo.py:_ring_edges），不是一条谓词。
    """
    by = str(spec.get("by", "all")).strip().lower()
    if by == "all":
        return {e.index for e in edges}
    if by == "index":
        wanted = {int(i) for i in (spec.get("index") or [])}
        return {e.index for e in edges if e.index in wanted}
    if by == "boundary":
        return {e.index for e in edges if e.is_boundary}
    if by == "sharp":
        return {e.index for e in edges if not e.smooth}
    if by == "axis":
        raw_axis = spec.get("axis", (0.0, 0.0, 1.0))
        axis = _normalize((float(raw_axis[0]), float(raw_axis[1]), float(raw_axis[2])))
        dot_min = float(spec.get("dot_min", 0.9))
        return {e.index for e in edges if abs(_dot(e.direction, axis)) >= dot_min}
    if by == "ring":
        raise ValueError("ring_edge_dict_selector: {by:'ring'} 由 geo_impl/topo.py:_ring_edges 处理")
    raise ValueError(f"unknown_edge_dict_selector: {by!r}")


def _eval_rim_edges(
    rim_kind: str,
    edges: Sequence[EdgeRecord],
    faces: Sequence[FaceRecord],
    cos_tol: float,
    eps: float,
) -> set[int]:
    if rim_kind == "top_rim":
        top_ids = _eval_face_expr("top", faces, cos_tol, eps)
        return {
            e.index
            for e in edges
            if any(fi in top_ids for fi in e.face_indices)
            and (e.is_boundary or any(fi not in top_ids for fi in e.face_indices))
        }
    if rim_kind == "bottom_rim":
        bot_ids = _eval_face_expr("bottom", faces, cos_tol, eps)
        return {
            e.index
            for e in edges
            if any(fi in bot_ids for fi in e.face_indices)
            and (e.is_boundary or any(fi not in bot_ids for fi in e.face_indices))
        }
    # outer_rim: edges lying on the XY outer envelope (max radial distance or boundary)
    if not edges:
        return set()
    radii = [math.hypot(e.midpoint[0], e.midpoint[1]) for e in edges]
    max_r = max(radii)
    return {
        e.index
        for e, r in zip(edges, radii)
        if e.is_boundary or abs(r - max_r) <= max(eps, 1e-3 * max(1.0, max_r))
    }


def _eval_edge_string(
    token: str,
    edges: Sequence[EdgeRecord],
    faces: Sequence[FaceRecord],
    cos_tol: float,
    vertical_min_dihedral_deg: float,
    eps: float,
) -> set[int]:
    key = token.strip().lower()
    if key == "all":
        return {e.index for e in edges}
    if key == "boundary":
        return {e.index for e in edges if e.is_boundary}
    if key == "vertical":
        # Direction aligned with Z AND dihedral angle >= threshold so smooth
        # cylindrical/subdivision seams are skipped.
        return {
            e.index
            for e in edges
            if abs(e.direction[2]) >= cos_tol and _edge_is_sharp(e, vertical_min_dihedral_deg)
        }
    if key == "horizontal":
        return {e.index for e in edges if abs(e.direction[2]) <= (1.0 - cos_tol)}
    if key in ("top_rim", "bottom_rim", "outer_rim"):
        return _eval_rim_edges(key, edges, faces, cos_tol, eps)
    m_sharp = _SHARP_RE.match(key)
    if m_sharp:
        deg = float(m_sharp.group(1)) if m_sharp.group(1) else 30.0
        return {e.index for e in edges if _edge_is_sharp(e, deg)}
    m_cmp = _AXIS_CMP_RE.match(key)
    if m_cmp:
        axis_idx = {"x": 0, "y": 1, "z": 2}[m_cmp.group(1).lower()]
        op = m_cmp.group(2)
        threshold = float(m_cmp.group(3))
        return {e.index for e in edges if _compare(e.midpoint[axis_idx], op, threshold)}
    raise ValueError(f"unknown_edge_selector: {token!r}")


def _eval_edge_expr(
    selector: Any,
    edges: Sequence[EdgeRecord],
    faces: Sequence[FaceRecord],
    cos_tol: float,
    vertical_min_dihedral_deg: float,
    eps: float,
) -> set[int]:
    all_ids = {e.index for e in edges}
    if selector is None:
        return all_ids
    if isinstance(selector, str):
        return _eval_edge_string(selector, edges, faces, cos_tol, vertical_min_dihedral_deg, eps)
    if isinstance(selector, OnFaces):
        f_ids = _eval_face_expr(selector.face_selector, faces, cos_tol, eps)
        return {e.index for e in edges if any(fi in f_ids for fi in e.face_indices)}
    if isinstance(selector, Between):
        a_ids = _eval_face_expr(selector.face_a, faces, cos_tol, eps)
        b_ids = _eval_face_expr(selector.face_b, faces, cos_tol, eps)
        return {
            e.index
            for e in edges
            if any(fi in a_ids for fi in e.face_indices)
            and any(fi in b_ids for fi in e.face_indices)
        }
    if isinstance(selector, And):
        acc = set(all_ids)
        for sub in selector.items:
            acc &= _eval_edge_expr(sub, edges, faces, cos_tol, vertical_min_dihedral_deg, eps)
        return acc
    if isinstance(selector, Or):
        acc: set[int] = set()
        for sub in selector.items:
            acc |= _eval_edge_expr(sub, edges, faces, cos_tol, vertical_min_dihedral_deg, eps)
        return acc
    if isinstance(selector, Not):
        return all_ids - _eval_edge_expr(
            selector.item, edges, faces, cos_tol, vertical_min_dihedral_deg, eps
        )
    if isinstance(selector, dict):
        if "and" in selector:
            return _eval_edge_expr(
                And(*selector["and"]), edges, faces, cos_tol, vertical_min_dihedral_deg, eps
            )
        if "or" in selector:
            return _eval_edge_expr(
                Or(*selector["or"]), edges, faces, cos_tol, vertical_min_dihedral_deg, eps
            )
        if "not" in selector:
            return _eval_edge_expr(
                Not(selector["not"]), edges, faces, cos_tol, vertical_min_dihedral_deg, eps
            )
        if "on_faces" in selector:
            return _eval_edge_expr(
                OnFaces(selector["on_faces"]),
                edges,
                faces,
                cos_tol,
                vertical_min_dihedral_deg,
                eps,
            )
        if "by" in selector:
            return _eval_legacy_edge_dict(selector, edges)
        if "between" in selector and isinstance(selector["between"], (list, tuple)) and len(selector["between"]) == 2:
            return _eval_edge_expr(
                Between(selector["between"][0], selector["between"][1]),
                edges,
                faces,
                cos_tol,
                vertical_min_dihedral_deg,
                eps,
            )
    if isinstance(selector, (list, tuple)):
        wanted = {int(i) for i in selector}
        return all_ids & wanted
    if callable(selector):
        return {e.index for e in edges if bool(selector(e))}
    raise ValueError(f"unsupported_edge_selector: {selector!r}")


def select_edges(
    edges: Sequence[EdgeRecord],
    faces: Sequence[FaceRecord],
    selector: Any,
    *,
    cos_tol: float = 0.8660254,
    vertical_min_dihedral_deg: float = 20.0,
    eps: float = 1e-4,
    only_selected: bool = False,
    strict_nonempty: bool = False,
) -> SelectionResult:
    """Evaluate a semantic edge selector against pure-logic ``EdgeRecord`` items."""
    pool = [e for e in edges if e.selected] if only_selected else list(edges)
    matched = sorted(
        _eval_edge_expr(selector, pool, faces, cos_tol, vertical_min_dihedral_deg, eps)
    )
    if not matched:
        if strict_nonempty:
            raise EmptySelectionError(selector, "edges")
        return SelectionResult(
            kind="edges",
            indices=(),
            selector=selector,
            empty=True,
            warning=f"WARN: edge selector {selector!r} matched 0 edges",
        )
    return SelectionResult(kind="edges", indices=tuple(matched), selector=selector)


# ─────────────────────────── bmesh runtime adapter ───────────────────────────


def _decode_layer_str(raw: Any) -> str | None:
    if raw is None:
        return None
    if isinstance(raw, bytes):
        text = raw.decode("utf-8", errors="ignore").strip()
        return text or None
    text = str(raw).strip()
    return text or None


def tag_bmesh_faces(bm: Any, faces: Sequence[Any], tag: str | None = None, op_id: str | None = None) -> int:
    """Stamp semantic tag and/or op lineage onto bmesh faces via custom string layers."""
    tag_layer = bm.faces.layers.string.get(TAG_LAYER_NAME) or bm.faces.layers.string.new(TAG_LAYER_NAME)
    op_layer = bm.faces.layers.string.get(OP_LAYER_NAME) or bm.faces.layers.string.new(OP_LAYER_NAME)
    count = 0
    for f in faces:
        if tag is not None:
            f[tag_layer] = str(tag).encode("utf-8")
        if op_id is not None:
            f[op_layer] = str(op_id).encode("utf-8")
        count += 1
    return count


def snapshot_bmesh(bm: Any) -> tuple[list[FaceRecord], list[EdgeRecord]]:
    """Convert a live Blender ``bmesh.types.BMesh`` (or duck-typed mock) into pure records."""
    bm.faces.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    tag_layer = bm.faces.layers.string.get(TAG_LAYER_NAME)
    op_layer = bm.faces.layers.string.get(OP_LAYER_NAME)
    face_records: list[FaceRecord] = []
    for idx, f in enumerate(bm.faces):
        center = f.calc_center_median()
        n = f.normal
        face_records.append(
            FaceRecord(
                index=idx,
                normal=(float(n[0]), float(n[1]), float(n[2])),
                center=(float(center[0]), float(center[1]), float(center[2])),
                area=float(f.calc_area()),
                tag=_decode_layer_str(f[tag_layer]) if tag_layer is not None else None,
                op_id=_decode_layer_str(f[op_layer]) if op_layer is not None else None,
                selected=bool(getattr(f, "select", False)),
            )
        )
    edge_records: list[EdgeRecord] = []
    for idx, e in enumerate(bm.edges):
        co0 = e.verts[0].co
        co1 = e.verts[1].co
        linked = tuple(int(lf.index) for lf in e.link_faces)
        dihedral: float | None = None
        if len(e.link_faces) == 2:
            try:
                dihedral = math.degrees(float(e.calc_face_angle()))
            except ValueError:
                dihedral = 0.0
        edge_records.append(
            EdgeRecord(
                index=idx,
                v0=(float(co0[0]), float(co0[1]), float(co0[2])),
                v1=(float(co1[0]), float(co1[1]), float(co1[2])),
                face_indices=linked,
                dihedral_deg=dihedral,
                is_boundary=bool(getattr(e, "is_boundary", len(linked) <= 1)),
                selected=bool(getattr(e, "select", False)),
                smooth=bool(getattr(e, "smooth", True)),
            )
        )
    return face_records, edge_records


def _refresh_lookup(bm: Any) -> None:
    """Make bm.faces[i] / bm.edges[i] legal after topology edits.

    索引是缓存: 增删元素后旧索引指向别的元素（stale index 会选错面/边）。ensure_lookup_table
    重建查找表，index_update 把 element.index 重新对齐到序列位置 —— 快照的 idx 与
    bm.faces[i] 才是同一个东西。duck-typed 替身没有这两个方法时跳过（列表本身按位取）。
    """
    for seq in (bm.faces, bm.edges):
        ensure = getattr(seq, "ensure_lookup_table", None)
        if callable(ensure):
            ensure()
        refresh = getattr(seq, "index_update", None)
        if callable(refresh):
            refresh()


def select_bmesh_faces(
    bm: Any,
    selector: Any,
    *,
    only_selected: bool = False,
    strict_nonempty: bool = False,
) -> tuple[list[Any], SelectionResult]:
    """Select live bmesh faces using semantic selectors."""
    _refresh_lookup(bm)
    face_records, _ = snapshot_bmesh(bm)
    res = select_faces(
        face_records,
        selector,
        only_selected=only_selected,
        strict_nonempty=strict_nonempty,
    )
    return [bm.faces[i] for i in res.indices], res


def select_bmesh_edges(
    bm: Any,
    selector: Any,
    *,
    only_selected: bool = False,
    strict_nonempty: bool = False,
) -> tuple[list[Any], SelectionResult]:
    """Select live bmesh edges using semantic selectors."""
    _refresh_lookup(bm)
    face_records, edge_records = snapshot_bmesh(bm)
    res = select_edges(
        edge_records,
        face_records,
        selector,
        only_selected=only_selected,
        strict_nonempty=strict_nonempty,
    )
    return [bm.edges[i] for i in res.indices], res
