# -*- coding: utf-8 -*-
"""图像像素预算（生产者侧）：面积闸与布局求解 —— 纯逻辑，**不 import bpy**。

为什么有它：供应商在把图送进视觉编码器前会先压到自己的预算（DeepSeek 约 1300×1300
≈1.6M 像素，Anthropic 长边 1568，Gemini 768 级）。超了就被静默重采样，小格细节在编码
阶段就丢。拼图只按"总宽 ≤1700"收敛是**不够**的 —— 12 格 tile=420 拼出 2.22M、16 格
3.32M，被压 0.85×/0.69× 后每格只剩 356/292 px。判据必须是 **面积 + 长边**。

策略（为什么不是"缩到能放下"）：格内可读性 ≈ tile，所以
  1) 原样能放下 → 不动；
  2) 单张内小幅缩 tile（≥70% 请求值）→ 保住"一张图"的调用次数；
  3) 再不行就**拆 parts**（保持大 tile），而不是把 16 格缩成 160 px 的一张小图 ——
     后者像素是省了，可什么都看不见。

口径与 runtime/config-image.ts 同一组默认值（deepseek profile）。map:
  assess(...)     单张图的预算评估（fits / 预计缩放 / 等效长边）
  fit_layout(...) 布局求解：ok / shrunk / split / unsatisfiable

spec: docs/证据分级与读图纪律.md §8（供应商像素预算）
"""
import os

DEFAULT_MAX_PX = 1690000      # = 1300×1300，与 IMAGE_PROFILES.deepseek 同口径
DEFAULT_MAX_EDGE = 1300
MIN_TILE = 160                # 再小就认不出格内内容，宁可拆 parts
KEEP_RATIO = 0.7              # 单张内允许缩到的比例下限（再小就改拆 parts）
GROW_CAP = 1024               # 不知道源图尺寸时的长大上限（see 最大档位 1280 以内）
PAD = 6
LEGEND_H = 22
TILE_STEP = 4
MAX_COLS_TRIED = 12


def _pos_int(value):
    """真整数才算数（0/负数/NaN/乱串一律 None）。"""
    if value is None or value == "":
        return None
    try:
        n = int(float(value))
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def resolve_budget(max_px=None, max_edge=None, env=None):
    """显式参数 → 环境变量 → 默认值。返回 {max_px,max_edge,source}。"""
    environ = os.environ if env is None else env
    px = _pos_int(max_px)
    src_px = "arg"
    if px is None:
        px = _pos_int(environ.get("DSH_BLENDER_IMAGE_MAX_PX") if hasattr(environ, "get") else None)
        src_px = "env" if px is not None else "default"
    edge = _pos_int(max_edge)
    src_edge = "arg"
    if edge is None:
        edge = _pos_int(environ.get("DSH_BLENDER_IMAGE_MAX_EDGE") if hasattr(environ, "get") else None)
        src_edge = "env" if edge is not None else "default"
    return {
        "max_px": px if px is not None else DEFAULT_MAX_PX,
        "max_edge": edge if edge is not None else DEFAULT_MAX_EDGE,
        "source": {"max_px": src_px, "max_edge": src_edge},
    }


def assess(width, height, max_px=None, max_edge=None, env=None):
    """单张图：像素量、是否超预算、预计被压多少倍、等效长边剩多少。"""
    w, h = max(0, int(width)), max(0, int(height))
    bud = resolve_budget(max_px, max_edge, env)
    px = w * h
    cap_px, cap_edge = bud["max_px"], bud["max_edge"]
    long_edge = max(w, h)
    scale = 1.0
    if px > cap_px and px > 0:
        scale = min(scale, (cap_px / float(px)) ** 0.5)
    if long_edge > cap_edge and long_edge > 0:
        scale = min(scale, cap_edge / float(long_edge))
    return {
        "width": w,
        "height": h,
        "px": px,
        "max_px": cap_px,
        "max_edge": cap_edge,
        "fits": bool(px <= cap_px and long_edge <= cap_edge),
        "scale": round(scale, 4),
        "effective_edge": int(round(long_edge * scale)) if long_edge else 0,
        "source": bud["source"],
    }


def _cols_for(n, tile, cols, max_width=1700):
    """列数：显式给了就用（并夹到 1..n），否则按总宽收敛（与旧行为逐位一致）。"""
    if cols and int(cols) > 0:
        return max(1, min(int(cols), int(n)))
    return int(min(int(n), max(1, max_width // (int(tile) + 8))))


def _sheet_size(n, tile, cols):
    rows = int((int(n) + int(cols) - 1) // int(cols))
    width = int(cols) * int(tile) + (int(cols) + 1) * PAD
    height = rows * int(tile) + (rows + 1) * PAD + LEGEND_H
    return width, height, rows


def _pack(n, tile, cols, budget, parts=1, reason="ok"):
    width, height, rows = _sheet_size(n, tile, cols)
    return {
        "n": int(n),
        "tile": int(tile),
        "cols": int(cols),
        "rows": int(rows),
        "width": width,
        "height": height,
        "px": width * height,
        "max_px": budget["max_px"],
        "max_edge": budget["max_edge"],
        "fits": bool(width * height <= budget["max_px"] and max(width, height) <= budget["max_edge"]),
        "parts": int(parts),
        "per_part": (int(n) if int(parts) <= 1 else int(-(-n // parts))),
        "reason": reason,
    }


def _fits(tile, cols, n, budget):
    width, height, _ = _sheet_size(n, tile, cols)
    return width * height <= budget["max_px"] and max(width, height) <= budget["max_edge"]


def _best_for(n, tile_hi, tile_lo, cols, budget):
    """在 [tile_lo, tile_hi] 里找最大的合规 tile（同 tile 取面积最小的列数）。"""
    fixed = _cols_for(n, tile_lo, cols) if cols else None
    t = int(tile_hi)
    while t >= int(tile_lo):
        if fixed is not None:
            if _fits(t, fixed, n, budget):
                return t, fixed
        else:
            best = None
            for c in range(1, min(int(n), MAX_COLS_TRIED) + 1):
                if not _fits(t, c, n, budget):
                    continue
                width, height, _ = _sheet_size(n, t, c)
                if best is None or width * height < best[1]:
                    best = (c, width * height)
            if best is not None:
                return t, best[0]
        t -= TILE_STEP
    return None


def _max_tile(n, cols, budget, hi, lo=48):
    """固定列数时能放下的最大 tile（面积/长边对 tile 单调，二分）。"""
    lo = max(48, int(lo))
    hi = max(lo, int(hi))
    if not _fits(lo, cols, n, budget):
        return None
    best = lo
    while lo <= hi:
        mid = (lo + hi) // 2
        if _fits(mid, cols, n, budget):
            best = mid
            lo = mid + 1
        else:
            hi = mid - 1
    return best


def _grow(n, tile_cap, cols, budget, min_tile=MIN_TILE):
    """把 tile **长到**预算允许的最大值（近 1:1 优先）。

    为什么要长：只会缩的布局会白扔预算 —— 4 视图（前/侧/顶/透视）按旧规则是 3+1 的
    1284×880 = 1.13M，而 1.69M 预算放得下 2×2 的 630 px 格（1278×1300 = 1.66M），
    每格线性分辨率高 50%。格内可读性 ≈ tile，所以"用满预算"就是直接换细节。
    同 tile 先取**更接近 1:1** 的列数，再取面积更小者（\"格大\"优先，不是\"图小\"优先）。
    """
    cands = [int(cols)] if cols else list(range(1, min(int(n), MAX_COLS_TRIED) + 1))
    root = float(n) ** 0.5
    best = None
    for c in cands:
        t = _max_tile(n, c, budget, tile_cap, min_tile)
        if t is None:
            continue
        width, height, _ = _sheet_size(n, t, c)
        key = (t, -abs(c - root), -width * height)
        if best is None or key > best[0]:
            best = (key, t, c)
    return (best[1], best[2]) if best else None


def fit_layout(n, tile, cols=None, max_px=None, max_edge=None, min_tile=MIN_TILE,
               env=None, source_edge=None, grow=False):
    """把 n 张图的拼图布局装进预算（先用满、再保"一张图"、最后才拆）。

    grow=True：先长到预算上限（受 source_edge 约束，不放大源图）。
    reason: ok（原样合规）/ grown（长到上限，仍是一张）/ shrunk（缩了 tile，仍是一张）/
            split（拆成 parts 张）/ unsatisfiable（预算小到单格都放不下，调用方必须如实报错）
    """
    n = max(1, int(n))
    tile = max(48, min(2048, int(tile)))
    budget = resolve_budget(max_px, max_edge, env)
    # 不放大源图：tile 超过源帧长边只会把像素拉大，不会多出细节。
    tile_cap = max(int(min_tile), min(2048, int(source_edge) if source_edge else GROW_CAP))
    if grow:
        hit = _grow(n, min(tile_cap, 2048), cols, budget, min_tile)
        if hit:
            return _pack(n, hit[0], hit[1], budget, 1, "grown")
    base = min(tile, tile_cap)
    cols0 = _cols_for(n, base, cols)
    if _fits(base, cols0, n, budget):
        return _pack(n, base, cols0, budget, 1, "ok" if base == tile else "shrunk")

    # 2) 单张内小幅缩 tile（保调用次数）：下限 = max(地板, 70% 基准值)
    keep_lo = max(int(min_tile), int(base * KEEP_RATIO))
    hit = _best_for(n, base, keep_lo, cols, budget)
    if hit:
        return _pack(n, hit[0], hit[1], budget, 1, "shrunk")

    # 3) 拆 parts：parts 从小到大，第一个能放下就停（per = ceil(n/parts)）
    for parts in range(2, n + 1):
        per = int(-(-n // parts))
        hit = _best_for(per, base, min_tile, cols, budget)
        if hit:
            return _pack(per, hit[0], hit[1], budget, parts, "split")

    # 4) 一个格子都放不下 ⇒ 预算不可满足（别假装成功）
    return _pack(1, min_tile, 1, budget, n, "unsatisfiable")
