# -*- coding: utf-8 -*-
"""core/raycast_batch.py —— 全仓唯一的 ray_cast 推进循环 + 三处调用点已无裸循环。

口径来源：runtime/py/core/audit_impl/overlap.py 顶部注释（命中后必须沿方向前进 eps，
否则原地自命中；迭代上限写死并回报 unknown）。这里用**不依赖 bpy** 的最小 BVHTree 替身
（只实现 ray_cast(origin, direction, distance=None) → (loc, normal, index, dist)）把
三条口径钉住：批量命中/未命中、eps 前进不自命中、迭代上限截断、贴面记 unknown。

真机几何（真 BVHTree 的 float32 落点、真实三角面）只能在 Blender 里验：见 e2e 层；
本文件断言的是"循环与口径只有一份"这件事本身，不声称几何精度。
"""
import ast
import importlib.util
import os
import sys

import numpy as np
import pytest

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
HELPER = os.path.join(ROOT, "runtime", "py", "core", "raycast_batch.py")
CALL_SITES = (
    os.path.join(ROOT, "runtime", "py", "core", "audit_impl", "common.py"),
    os.path.join(ROOT, "runtime", "py", "core", "audit_impl", "overlap.py"),
    os.path.join(ROOT, "runtime", "py", "assembly", "assembly_impl", "common.py"),
)
MISS = (None, None, None, None)


def _load_helper():
    spec = importlib.util.spec_from_file_location("dsh_raycast_batch_under_test", HELPER)
    module = importlib.util.module_from_spec(spec)
    sys.modules["dsh_raycast_batch_under_test"] = module
    spec.loader.exec_module(module)
    return module


rb = _load_helper()


class AxisSlab:
    """最小 BVHTree.ray_cast 替身：每个轴上一组"垂直该轴"的无限平面。

    ```snap``` 复现实测口径：起点落在平面附近（float32 把命中点算到真平面之前）时
    返回 dist=0 —— 只有当推进步长 eps > snap 时下一发才不会原地再命中同一张面。
    """

    def __init__(self, planes_by_axis, snap=0.0):
        self.planes = {int(k): sorted(float(v) for v in vs) for k, vs in dict(planes_by_axis).items()}
        self.snap = float(snap)
        self.calls = 0

    def ray_cast(self, origin, direction, distance=None):
        self.calls += 1
        o = [float(origin[0]), float(origin[1]), float(origin[2])]
        d = [float(direction[0]), float(direction[1]), float(direction[2])]
        axis = max(range(3), key=lambda k: abs(d[k]))
        if abs(d[axis]) < 1e-15:
            return MISS
        norm = (d[0] ** 2 + d[1] ** 2 + d[2] ** 2) ** 0.5
        best = None
        for idx, value in enumerate(self.planes.get(axis, ())):
            gap = o[axis] - value
            if abs(gap) <= self.snap and abs(d[axis]) > 0.0:
                t = 0.0                      # 起点贴面：float32 落回真平面之前
            else:
                t = (value - o[axis]) / d[axis]
                if t <= 0.0:
                    continue
            dist = t * norm
            if distance is not None and dist > float(distance):
                continue
            if best is None or dist < best[0]:
                best = (dist, t, idx)
        if best is None:
            return MISS
        dist, t, idx = best
        loc = (o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t)
        nor = [0.0, 0.0, 0.0]
        nor[axis] = -1.0 if d[axis] > 0 else 1.0
        return (loc, tuple(nor), idx, dist)


# ── ds_raycast_batch：批量首命中 ────────────────────────────────────────────────

def test_batch_returns_loc_normal_index_dist_arrays():
    tree = AxisSlab({0: [0.5]})
    out = rb.ds_raycast_batch(tree, [(-1.0, 0.0, 0.0), (2.0, 0.0, 0.0)],
                              [(1.0, 0.0, 0.0), (-1.0, 0.0, 0.0)])
    assert out["count"] == 2
    assert out["loc"].shape == (2, 3) and out["normal"].shape == (2, 3)
    assert out["index"].shape == (2,) and out["dist"].shape == (2,)
    assert out["index"].dtype == np.int64
    assert out["hit"].tolist() == [True, True]
    assert out["loc"][0].tolist() == pytest.approx([0.5, 0.0, 0.0])
    assert out["loc"][1].tolist() == pytest.approx([0.5, 0.0, 0.0])
    assert out["dist"][0] == pytest.approx(1.5)
    assert out["dist"][1] == pytest.approx(1.5)
    # 两条射线的法线方向相反（同一个轴的 -Z... 这里按轴 0 给 ±1）
    assert out["normal"][0][0] == pytest.approx(-1.0)
    assert out["normal"][1][0] == pytest.approx(1.0)
    # 首命中语义（max_steps=1）不是"走完了"，但也不是未知
    assert out["status"] == ["hit", "hit"]
    assert out["unknown"].tolist() == [False, False]


def test_batch_miss_is_nan_inf_not_zero():
    tree = AxisSlab({0: [0.5]})
    out = rb.ds_raycast_batch(tree, [(0.0, 0.0, 0.0), (0.0, 0.0, 0.0)],
                              [(0.0, 1.0, 0.0), (-1.0, 0.0, 0.0)])
    # 第一条：+Y 方向这条轴上没有面 → 未命中
    assert out["hit"].tolist() == [False, False]
    assert bool(np.isnan(out["loc"][0]).all()) and bool(np.isnan(out["normal"][0]).all())
    assert out["index"].tolist() == [-1, -1]
    assert bool(np.isinf(out["dist"]).all())
    assert out["unknown"].tolist() == [False, False]
    assert out["status"] == ["end", "end"]


def test_batch_length_mismatch_is_an_error():
    with pytest.raises(ValueError):
        rb.ds_raycast_batch(AxisSlab({0: [0.5]}), [(0.0, 0.0, 0.0)], [])


# ── ds_ray_march：eps 前进 / 迭代上限 ──────────────────────────────────────────

def test_eps_advance_prevents_self_hit():
    """eps > float32 落点误差 → 命中一次就前进，不再原地自命中。"""
    tree = AxisSlab({0: [0.0]}, snap=1e-7)
    out = rb.ds_ray_march(tree, (-1.0, 0.0, 0.0), (1.0, 0.0, 0.0), max_steps=16, eps=1e-6)
    assert out["hits"] == 1
    assert out["status"] == rb.STATUS_END


def test_eps_too_small_self_hits_until_the_step_cap():
    """反例：eps 小于落点误差 → 同一张面反复以 dist=0 命中 → 撞上限、状态 capped（不猜）。"""
    tree = AxisSlab({0: [0.0]}, snap=1e-7)
    out = rb.ds_ray_march(tree, (-1.0, 0.0, 0.0), (1.0, 0.0, 0.0), max_steps=8, eps=1e-9)
    assert out["hits"] == 8
    assert out["status"] == rb.STATUS_CAPPED


def test_iteration_cap_is_reported_as_unknown_not_as_parity():
    """上限截断：capped_is_unknown=True ⇒ 点记 unknown（未分析 ≠ 外侧）；关掉才用奇偶。"""
    tree = AxisSlab({0: [0.0]}, snap=1e-6)
    pts = [(-1.0, 0.0, 0.0)]
    # collect=False：只要次数与状态，不留命中点（奇偶调用点的内存口径）
    lean = rb.ds_ray_march(tree, (-1.0, 0.0, 0.0), (1.0, 0.0, 0.0), max_steps=4, eps=1e-9,
                           on_surface=rb.ON_SURFACE_COUNT, collect=False)
    assert lean["hits"] == 4 and lean["points"] == [] and lean["status"] == rb.STATUS_CAPPED
    mask, unknown, stats = rb.ds_ray_parity(tree, pts, ((1.0, 0.0, 0.0),), max_steps=4, eps=1e-9,
                                            on_surface=rb.ON_SURFACE_COUNT)
    assert unknown == 1
    assert mask.tolist() == [False]
    assert stats["max_hits"] == 4            # 上限就是 4 次命中，多一次都不猜
    assert stats["rays"] == 1 and stats["points_total"] == 1

    mask2, unknown2, _ = rb.ds_ray_parity(tree, pts, ((1.0, 0.0, 0.0),), max_steps=4, eps=1e-9,
                                          on_surface=rb.ON_SURFACE_COUNT, capped_is_unknown=False)
    assert unknown2 == 0
    assert mask2.tolist() == [False]          # 4 次命中 = 偶 ⇒ 外侧（历史口径）

    mask3, unknown3, _ = rb.ds_ray_parity(tree, pts, ((1.0, 0.0, 0.0),), max_steps=3, eps=1e-9,
                                          on_surface=rb.ON_SURFACE_COUNT, capped_is_unknown=False)
    assert unknown3 == 0 and mask3.tolist() == [True]     # 3 次命中 = 奇 ⇒ 内侧


# ── ds_ray_parity：多数票 / 贴面 / 包围盒 ──────────────────────────────────────

def test_parity_majority_vote_across_directions():
    three = AxisSlab({0: [0.5], 1: [0.5], 2: [0.5]})
    mask, unknown, stats = rb.ds_ray_parity(three, [(0.0, 0.0, 0.0)], rb.PARITY_AXES, max_steps=8)
    assert mask.tolist() == [True] and unknown == 0 and stats["rays"] == 3

    two = AxisSlab({0: [0.5], 1: [0.5]})
    mask, _, _ = rb.ds_ray_parity(two, [(0.0, 0.0, 0.0)], rb.PARITY_AXES, max_steps=8)
    assert mask.tolist() == [True]            # 2/3 票 = 多数

    one = AxisSlab({0: [0.5]})
    mask, _, _ = rb.ds_ray_parity(one, [(0.0, 0.0, 0.0)], rb.PARITY_AXES, max_steps=8)
    assert mask.tolist() == [False]           # 1/3 票 = 不过半


def test_parity_on_surface_point_is_unknown():
    """起点正贴在面上（dist ≤ 0）⇒ 奇偶不可判 ⇒ unknown（overlap 口径）。"""
    tree = AxisSlab({0: [0.0], 1: [0.0], 2: [0.0]}, snap=1e-6)
    mask, unknown, _ = rb.ds_ray_parity(tree, [(0.0, 0.0, 0.0)], rb.PARITY_AXES, max_steps=8,
                                        on_surface=rb.ON_SURFACE_UNKNOWN)
    assert unknown == 1 and mask.tolist() == [False]

    # pre_advance=True 先把起点推离表面 → 不再判 on_surface（推到面外之后没有面可打）
    mask2, unknown2, _ = rb.ds_ray_parity(tree, [(0.0, 0.0, 0.0)], rb.PARITY_AXES, max_steps=8,
                                          eps=1e-4, pre_advance=True,
                                          on_surface=rb.ON_SURFACE_UNKNOWN)
    assert unknown2 == 0 and mask2.tolist() == [False]


def test_parity_box_limits_rays_and_filters_points():
    """box 模式：射线锁在本侧 AABB 外一点点（盒外面的面打不到）；盒外的点不测、也不记 unknown。"""
    far = AxisSlab({0: [5.0]})
    free, _, free_stats = rb.ds_ray_parity(far, [(0.0, 0.0, 0.0)], rb.PARITY_AXES, max_steps=8)
    assert free_stats["max_hits"] == 1        # 不限长：+X 命中 5.0 那张面（1/3 票 → 外侧）

    lo, hi = (-1.0, -1.0, -1.0), (1.0, 1.0, 1.0)
    limited, unknown, lim_stats = rb.ds_ray_parity(far, [(0.0, 0.0, 0.0)], rb.PARITY_AXES, max_steps=8,
                                                   eps=1e-6, box=(lo, hi), pad=1e-5)
    assert limited.tolist() == [False] and unknown == 0     # 出不了盒 ⇒ 打不到 5.0 那张面
    assert lim_stats["max_hits"] == 0

    outside = rb.ds_ray_parity(far, [(3.0, 0.0, 0.0), (0.0, 0.0, 0.0)], rb.PARITY_AXES, max_steps=8,
                               eps=1e-6, box=(lo, hi), pad=1e-5, filter_outside_box=True)
    mask, unk, stats2 = outside
    assert mask.tolist() == [False, False]
    assert unk == 0
    assert stats2["points_total"] == 2 and stats2["points_in_own_bbox"] == 1
    assert stats2["eps_units"] == pytest.approx(1e-6)
    assert stats2["eps_note"] == rb.PARITY_EPS_NOTE


def test_ray_limit_divides_by_the_direction_component():
    """斜方向必须除以方向分量：漏除会让射线提前 1.73 倍被截断（实测把内侧判成外侧）。"""
    lo, hi = (0.0, 0.0, 0.0), (2.0, 3.0, 4.0)
    # 斜方向 (1,1,0)：min(2/1, 3/1) —— 漏除方向分量就会错拿 3 或 1.73 倍的轴对齐值
    assert rb.ds_ray_limit(lo, hi, (0.0, 0.0, 0.0), (1.0, 1.0, 0.0), 0.0) == pytest.approx(2.0)
    assert rb.ds_ray_limit(lo, hi, (0.0, 0.0, 0.0), (0.0, 1.0, 0.0), 0.5) == pytest.approx(3.5)
    assert rb.ds_ray_limit(lo, hi, (1.0, 1.0, 0.0), (1.0, 1.0, 0.0), 0.0) == pytest.approx(1.0)
    assert rb.ds_ray_limit(lo, hi, (0.0, 0.0, 0.0), (-1.0, 0.0, 0.0), 0.0) == pytest.approx(0.0)


def test_scale_eps_follows_coordinate_magnitude():
    # max(1e-6, 1e-5 × max(1, |x|, |y|, |z|))：原点附近 1e-5，100 单位处 1e-3
    assert rb.ds_scale_eps((0.0, 0.0, 0.0)) == pytest.approx(1e-5)
    assert rb.ds_scale_eps((1.0, 0.0, 0.0)) == pytest.approx(1e-5)
    assert rb.ds_scale_eps((100.0, 0.0, 0.0)) == pytest.approx(1e-3)
    assert rb.ds_scale_eps((100.0, 0.0, 0.0), floor=1e-9, scale=1e-2) == pytest.approx(1.0)


# ── 单实现守卫：三处调用点不再有裸 ray_cast 循环 ──────────────────────────────

def _source(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()


def _ray_cast_attr_nodes(path):
    """源码里真正的 `X.ray_cast(...)` 调用点（AST，注释/文档字符串不算）。"""
    tree = ast.parse(_source(path))
    return [n for n in ast.walk(tree)
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "ray_cast"]


def test_call_sites_have_no_bare_ray_cast_loop():
    for path in CALL_SITES:
        src = _source(path)
        assert _ray_cast_attr_nodes(path) == [], "%s 里还有裸 ray_cast 调用" % os.path.relpath(path, ROOT)
        assert "ds_ray_parity" in src, "%s 没有走共享 helper" % os.path.relpath(path, ROOT)


def test_helper_holds_the_only_ray_cast_call():
    calls = _ray_cast_attr_nodes(HELPER)
    assert len(calls) == 2          # _cast 的 max_dist 有/无两条分支，仍是同一个循环入口
    tree = ast.parse(_source(HELPER))
    assert [n for n in ast.walk(tree) if isinstance(n, ast.While)] == [], \
        "推进循环用 for + 计数上限，别写 while（上限语义要能一句话说清）"


def test_helper_keeps_numpy_lazy_and_bpy_free():
    tree = ast.parse(_source(HELPER))
    for node in tree.body:
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names = [n.name for n in node.names]
            module = getattr(node, "module", "") or ""
            assert not any(n.startswith("numpy") for n in names), node.lineno
            assert "numpy" not in module and "bpy" not in module, node.lineno
    assert "import numpy as np" in _source(HELPER)   # 只在函数内 import


def test_public_api_is_the_named_kernel_helper():
    for name in ("ds_raycast_batch", "ds_ray_march", "ds_ray_parity", "ds_ray_limit",
                 "ds_scale_eps", "PARITY_AXES", "PARITY_EPS_NOTE"):
        assert hasattr(rb, name), name
    assert rb.ds_raycast_batch(tree=AxisSlab({0: [0.5]}), origins=[(0.0, 0.0, 0.0)],
                               directions=[(1.0, 0.0, 0.0)])["hit"].tolist() == [True]
