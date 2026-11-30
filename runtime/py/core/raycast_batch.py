# -*- coding: utf-8 -*-
"""批量射线内核 helper —— 全仓唯一的 `ray_cast` 循环。

为什么有它：三处各写了一份"命中 → 沿方向前进 eps → 再打"的 Python 级循环
（audit 的壳包含性奇偶、assembly 的内外投票、audit 的干涉体积采样）。逐点 3 方向 × ≤4096 次，
单次配合检查就是 1.2 万–7 万次 Python 级射线，且三处 eps 口径/上限口径/unknown 口径各不相同。
这里收敛成一份实现，差异全部**参数化**（见每个参数），调用点只保留自己的调用姿态。

口径（与 runtime/py/core/audit_impl/overlap.py 顶部注释同一口径，别各说各话）：
  * ray_cast 命中后必须沿方向前进 eps 再打，否则原地自命中（同一张面 dist≈0 反复命中 → 奇偶翻转）；
  * eps 必须**大于 float32 几何的坐标分辨率**：命中点由 float32 算出会落在真平面之后
    （实测 0.499999911 vs 0.5）；eps 只有 1e-7 时下一发会以 dist=0 再命中同一张面 ——
    实测 459/50000 = 0.92% 的点被判成外侧，且集中在射线行程 t≈1 的一侧，是**系统性偏差**；
  * 迭代上限写死并**回报 unknown**：到上限还没走完的点不猜奇偶（"未分析 ≠ 外侧"）；
  * 起点正贴在面上（dist ≤ 0）⇒ 奇偶不可判 ⇒ 该点 unknown（overlap 口径）；
    历史口径（audit 壳包含性 / assembly 内外）把贴面命中当普通命中计数，用 on_surface="count" 保留。

对外（`tree` 只需满足 `tree.ray_cast(origin, direction[, distance])` 契约，即 BVHTree）：
    ds_raycast_batch(tree, origins, directions, ...)   批量首命中 → loc/normal/index/dist 数组
    ds_ray_march(tree, origin, direction, ...)         单条射线的连续命中（奇偶 / 厚度 / 迭代上限）
    ds_ray_parity(tree, points, directions, ...)       多方向多数票判内外 → (mask, unknown, stats)
    ds_ray_limit(lo, hi, p, direction, pad)            射线参数上限（出自身 AABB 就没得打了）
    ds_scale_eps(p)                                    按坐标量级给推进步长

依赖：纯 Python；numpy 只在函数内 import（模块顶层不碰 bpy / numpy，preload 安全）。
"""

RAYCAST_BATCH_VERSION = 1

# 三个轴向（audit 壳包含性判点的历史口径）与 float32 机器 epsilon
PARITY_AXES = ((1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0))
FLOAT32_EPS = 1.1920929e-07

# 命中后前进的步长策略
EPS_SCALE = "scale"          # 按坐标量级：max(1e-6, 1e-5 × max(1, |x|, |y|, |z|))（assembly 口径）
ON_SURFACE_COUNT = "count"        # 起点贴面也计一次命中（audit / assembly 历史口径）
ON_SURFACE_UNKNOWN = "unknown"    # 起点贴面 ⇒ 奇偶不可判 ⇒ 记 unknown（overlap 口径）

# ds_ray_march 的终止原因
STATUS_END = "end"                # 干净走完（射线到头 / 出了包围盒）
STATUS_HIT = "hit"                # 首命中语义（max_steps=1）：只问第一发，不是"没走完"
STATUS_CAPPED = "capped"          # 到迭代上限还没走完
STATUS_ON_SURFACE = "on_surface"  # 起点贴在面上，奇偶不可判

PARITY_EPS_NOTE = "推进步长 = max(span×1e-6, 8×float32_eps×坐标量级)"


def _v3(v):
    """任意 3-序列（tuple / list / Vector / ndarray 行）→ (float, float, float)。"""
    return (float(v[0]), float(v[1]), float(v[2]))


def ds_scale_eps(p, floor=1e-6, scale=1e-5):
    """按**坐标量级**给推进步长：固定 1e-6 在 100+ 单位的坐标上会被浮点精度吃掉。"""
    x, y, z = _v3(p)
    return max(float(floor), float(scale) * max(1.0, abs(x), abs(y), abs(z)))


def _eps_at(eps, p):
    """每次命中后重算步长：eps 可以是固定 float、callable(point)，None = 坐标量级策略。"""
    if eps is None:
        return ds_scale_eps(p)
    if callable(eps):
        return float(eps(p))
    return float(eps)


def ds_ray_limit(lo, hi, p, direction, pad):
    """射线**参数**上限：到本侧自身 AABB 边界外一点点（出了自己的包围盒就再也打不到面）。

    ★ 必须除以方向分量：direction 不一定是轴对齐单位向量（实测：漏除会让斜方向的射线提前
      1.73 倍被截断 → 全部点判成外侧）。
    """
    lim = None
    for k in range(3):
        dk = float(direction[k])
        if abs(dk) < 1e-15:
            continue
        d = ((float(hi[k]) - p[k]) if dk > 0 else (p[k] - float(lo[k]))) / abs(dk)
        lim = d if lim is None else min(lim, d)
    return pad if lim is None else (lim + pad)


def _cast(tree, origin, direction, max_dist=None):
    """一次 ray_cast → (loc, normal, index, dist) 或 None（没打到）。"""
    if max_dist is None:
        hit = tree.ray_cast(origin, direction)
    else:
        hit = tree.ray_cast(origin, direction, float(max_dist))
    if hit is None:
        return None
    loc, nor, idx, dist = hit[0], hit[1], hit[2], hit[3]
    if loc is None:
        return None
    return (_v3(loc),
            (_v3(nor) if nor is not None else None),
            (int(idx) if idx is not None else -1),
            (float(dist) if dist is not None else None))


def ds_ray_march(tree, origin, direction, max_steps=4096, eps=None, pre_advance=False,
                 max_dist=None, on_surface=ON_SURFACE_COUNT, collect=True):
    """单条射线沿方向**连续**命中（奇偶 / 厚度 / 迭代上限都在这一处）。

    参数（三处调用点的差异全在这里，别在调用点复制循环）：
      max_steps     迭代上限；走满还没走完 ⇒ status="capped"（未知，不猜）
      eps           命中后前进步长：float / callable(point) / None=ds_scale_eps
      pre_advance   第一次打之前是否先按 eps 前进（起点可能正好在面上）
      max_dist      射线参数上限：float / callable(当前起点) / None=不限（box 模式用 ds_ray_limit）
      on_surface    起点贴面（dist ≤ 0）怎么办：ON_SURFACE_COUNT 计数 / ON_SURFACE_UNKNOWN 记未知并停
      collect       是否保留每条命中的 (loc, normal, index, dist)；奇偶只要次数 ⇒ 传 False 省内存
                    （病态自命中时上限 4096 次 × 上千个点，留全部命中点是没必要的开销）

    返回 dict：hits（命中次数）/ status / points（按命中顺序的 (loc, normal, index, dist)）/ last
    """
    d = _v3(direction)
    p = _v3(origin)
    if pre_advance:
        e = _eps_at(eps, p)
        p = (p[0] + d[0] * e, p[1] + d[1] * e, p[2] + d[2] * e)
    cap = max(0, int(max_steps))
    hits, points, status = 0, [], STATUS_END
    for _ in range(cap):
        lim = max_dist(p) if callable(max_dist) else max_dist
        if lim is not None and float(lim) <= 0.0:
            break                                   # 射线已出自己的包围盒：不可能再命中
        hit = _cast(tree, p, d, lim)
        if hit is None:
            break                                   # 打不到 → 这条射线走完了
        loc, _nor, _idx, dist = hit
        if dist is not None and dist <= 0.0 and on_surface == ON_SURFACE_UNKNOWN:
            status = STATUS_ON_SURFACE              # 起点贴面：奇偶不可判，别硬判、也别计数
            break
        hits += 1
        if collect:
            points.append(hit)
        e = _eps_at(eps, loc)
        p = (loc[0] + d[0] * e, loc[1] + d[1] * e, loc[2] + d[2] * e)
    else:
        status = STATUS_CAPPED if cap > 0 else STATUS_END
    return {"hits": hits, "status": status, "points": points,
            "last": (points[-1] if points else None), "max_steps": cap}


def ds_raycast_batch(tree, origins, directions, max_steps=1, eps=None, pre_advance=False,
                     max_dist=None, on_surface=ON_SURFACE_COUNT):
    """批量 (origin, direction) 对**同一个** BVH / 对象树求命中 → loc/normal/index/dist 数组。

    每对 (origin, direction) 一条射线（两条序列等长）；max_steps=1（默认）是"首命中"语义，
    >1 时沿方向连续命中（与 ds_ray_march 同口径），dist 取最后一次命中。

    未命中：loc / normal = NaN、index = -1、dist = inf、hit=False、status="end"；
    命中且 max_steps=1（首命中语义）：status="hit"（只问第一发，不冒充"走完了"）；
    连续命中撞上迭代上限（max_steps>1）：status="capped" 且 unknown=True（**不猜**：未分析 ≠ 没命中）。
    返回 dict：count / loc (N,3) / normal (N,3) / index (N,) / dist (N,) / hit (N,) /
              unknown (N,) / status (list[str]) / max_hits
    """
    import numpy as np
    origins = list(origins or ())
    directions = list(directions or ())
    n = len(origins)
    if len(directions) != n:
        raise ValueError("ds_raycast_batch: origins 与 directions 必须等长（%d vs %d）"
                         % (n, len(directions)))
    loc = np.full((n, 3), np.nan, dtype=np.float64)
    nor = np.full((n, 3), np.nan, dtype=np.float64)
    idx = np.full(n, -1, dtype=np.int64)
    dst = np.full(n, np.inf, dtype=np.float64)
    hit = np.zeros(n, dtype=bool)
    unknown = np.zeros(n, dtype=bool)
    status = []
    max_hits = 0
    marching = max(1, int(max_steps))
    for i in range(n):
        r = ds_ray_march(tree, origins[i], directions[i], max_steps=marching, eps=eps,
                         pre_advance=pre_advance, max_dist=max_dist, on_surface=on_surface)
        st = STATUS_HIT if (r["status"] == STATUS_CAPPED and marching == 1) else r["status"]
        status.append(st)
        if r["hits"] > max_hits:
            max_hits = r["hits"]
        if st == STATUS_CAPPED:
            unknown[i] = True
        if r["points"]:
            hloc, hnor, hidx, hdist = r["points"][-1]
            loc[i] = hloc
            if hnor is not None:
                nor[i] = hnor
            idx[i] = hidx
            dst[i] = hdist if hdist is not None else np.inf
            hit[i] = True
    return {"count": n, "loc": loc, "normal": nor, "index": idx, "dist": dst,
            "hit": hit, "unknown": unknown, "status": status, "max_hits": max_hits}


def ds_ray_parity(tree, points, directions=PARITY_AXES, max_steps=4096, eps=None, pre_advance=False,
                  box=None, pad=None, on_surface=ON_SURFACE_UNKNOWN, capped_is_unknown=True,
                  filter_outside_box=False):
    """多方向射线奇偶判"点是否在闭合网格内" → (mask, unknown, stats)，多数票（votes×2 > rays）。

    三处调用点的差异（都参数化，调用点不再各写一份循环）：
      * audit 壳包含性：三轴、eps=1e-6、512 上限、capped_is_unknown=False、on_surface="count"
      * assembly 内外票：单方向、eps=None（坐标量级）、4096 上限、pre_advance=True
      * audit 干涉体积：dirs 可配、eps=span 口径、box+pad 限长、filter_outside_box=True、
        capped_is_unknown=True、on_surface="unknown"
    返回的 stats 就是回执里的 parity 块：points_total / points_in_own_bbox / rays / max_hits /
    eps_units / eps_note。
    """
    import numpy as np
    dirs = tuple(_v3(d) for d in (directions or PARITY_AXES))
    nd = max(1, len(dirs))
    n = int(len(points))
    mask = np.zeros(n, dtype=bool)
    eps_units = None if (eps is None or callable(eps)) else float(eps)
    if n == 0:
        return mask, 0, {"points_total": 0, "points_in_own_bbox": 0, "rays": nd, "max_hits": 0,
                         "eps_units": eps_units, "eps_note": PARITY_EPS_NOTE}
    lo = hi = None
    pad_v = 0.0
    if box is not None:
        lo, hi = _v3(box[0]), _v3(box[1])
        pad_v = float(pad) if pad is not None else (eps_units if eps_units is not None else 0.0) * 4.0
    if filter_outside_box:
        inside_box = np.ones(n, dtype=bool)
        try:
            arr = np.asarray(points, dtype=np.float64)      # 200k 采样点时这条必须是向量化的
        except (TypeError, ValueError):
            arr = np.asarray([_v3(p) for p in points], dtype=np.float64)
        if arr.ndim != 2 or arr.shape[0] != n:
            arr = np.asarray([_v3(p) for p in points], dtype=np.float64)
        for k in range(3):
            inside_box &= (arr[:, k] >= float(lo[k]) - 1e-12) & (arr[:, k] <= float(hi[k]) + 1e-12)
        test_idx = [int(i) for i in np.nonzero(inside_box)[0]]
    else:
        test_idx = list(range(n))
    # box 模式的射线上限按"方向"定型（上限只随当前起点变，方向不变）：别在点循环里现造闭包
    limit_fns = [(lambda q, dd=d: ds_ray_limit(lo, hi, q, dd, pad_v)) for d in dirs] \
        if box is not None else None
    unknown, maxhits = 0, 0
    for i in test_idx:
        p = _v3(points[i])
        votes, bad = 0, False
        for k_d, d in enumerate(dirs):
            r = ds_ray_march(tree, p, d, max_steps=max_steps, eps=eps, pre_advance=pre_advance,
                             max_dist=(limit_fns[k_d] if limit_fns is not None else None),
                             on_surface=on_surface, collect=False)
            if r["hits"] > maxhits:
                maxhits = r["hits"]
            if capped_is_unknown and r["status"] in (STATUS_CAPPED, STATUS_ON_SURFACE):
                bad = True
            if r["hits"] % 2 == 1:
                votes += 1
        if bad:
            unknown += 1                             # 未分析 ≠ 外侧：不猜
            continue
        mask[i] = bool(votes * 2 > nd)
    stats = {"points_total": n, "points_in_own_bbox": int(len(test_idx)), "rays": nd,
             "max_hits": int(maxhits), "eps_units": eps_units, "eps_note": PARITY_EPS_NOTE}
    return mask, int(unknown), stats


__all__ = [name for name in list(globals()) if not name.startswith("__")]
