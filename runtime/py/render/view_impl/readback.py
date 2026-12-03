# -*- coding: utf-8 -*-
"""Offscreen GPU readback probe, process-level cache accessors, and fallback decision."""
import time

from .common import (
    PROBE_GREY_RATIO,
    PROBE_GREY_TOL,
    PROBE_MIN_MARGIN,
    PROBE_MIN_RED,
    PROBE_NOISE_STEP,
    PROBE_SIZE,
    _hook,
)

# ---------------------------------------------------------------- 读回自检探针（看得到）
# 现场：某些驱动/GPU 组合下 GPUOffScreen.texture_color.read() 整体失效 ——
# 接口照旧回 ok:true，画面却是固定条纹/黑白噪点，模型"看不到"真实场景且无从察觉。
# 做法：首次捕获前跑一次 8×8 纯红 clear → 读回 → 判 R 是否显著高于 G/B，结果按进程缓存；
# 判不可信就直接走 render.opengl（不再先画一张花屏再降级）。
# 判定 / 缓存 / 降级决策都是纯函数或可注入依赖，所以没有真 GPU 也能单测
# （tests/unit/python/test_view_readback_probe.py）；真机画质属 E2E 未覆盖项。
_READBACK_CACHE = {}             # {"verdict": {...}}：进程级缓存（探针只在首次真跑）


def readback_verdict(rgba, w, h):
    """纯函数：判一次离屏读回是否可信 → {ok, code, why, stats}。

    code 的口径（按严重度依次判，命中即返回）：
      buffer_size      字节数不是 w*h*4（float 读回 / 截断读回都不是 8bit RGBA）
      blank            全图同一个值（FBO 没真正绘制）
      channel_collapse 每像素 R≈G≈B（颜色通道失效，画面只剩亮度：灰度/黑白噪点）
      noise            相邻像素狂跳（彩色噪点/花屏）
      not_red          画面有内容但 clear 的纯红不在（固定条纹/异色）
      ok               R 显著高于 G/B，读回可信
    只做像素统计，不碰 bpy/gpu —— 所以真机与单测走同一条判据。
    """
    w = int(w or 0); h = int(h or 0)
    buf = rgba if isinstance(rgba, (bytes, bytearray)) else bytearray(rgba or b"")
    need = w * h * 4
    stats = {"w": w, "h": h, "bytes": len(buf), "expected_bytes": need}
    if w <= 0 or h <= 0 or len(buf) != need:
        return {"ok": False, "code": "buffer_size",
                "why": "读回字节数 %d != w*h*4 = %d（%d×%d RGBA8）：读回来的不是 8bit RGBA"
                       % (len(buf), need, w, h), "stats": stats}
    n = w * h
    sr = sg = sb = 0
    grey = 0
    step_sum = 0
    step_n = 0
    lo, hi = 255, 0
    for i in range(n):
        j = i * 4
        r = buf[j]; g = buf[j + 1]; b = buf[j + 2]
        sr += r; sg += g; sb += b
        lo = min(lo, r, g, b); hi = max(hi, r, g, b)
        if abs(r - g) <= PROBE_GREY_TOL and abs(g - b) <= PROBE_GREY_TOL:
            grey += 1
        if i % w:                                  # 同一行内的相邻像素
            k = j - 4
            step_sum += abs(r - buf[k]) + abs(g - buf[k + 1]) + abs(b - buf[k + 2])
            step_n += 3
    mean_r = sr / float(n); mean_g = sg / float(n); mean_b = sb / float(n)
    margin = mean_r - max(mean_g, mean_b)
    grey_ratio = grey / float(n)
    step = (step_sum / float(step_n)) if step_n else 0.0
    stats.update({"mean_r": round(mean_r, 3), "mean_g": round(mean_g, 3), "mean_b": round(mean_b, 3),
                  "red_margin": round(margin, 3), "grey_ratio": round(grey_ratio, 4),
                  "step": round(step, 3), "min_byte": lo, "max_byte": hi})
    if hi - lo <= 2:
        return {"ok": False, "code": "blank",
                "why": "读回 %d×%d 全是同一个值（min=max=%d）：FBO 没真正绘制/读回" % (w, h, lo),
                "stats": stats}
    if grey_ratio >= PROBE_GREY_RATIO:
        return {"ok": False, "code": "channel_collapse",
                "why": "读回 RGB 三通道相同（灰度像素 %.1f%%），颜色通道失效：mean=(%.0f,%.0f,%.0f)"
                       % (grey_ratio * 100.0, mean_r, mean_g, mean_b), "stats": stats}
    if step >= PROBE_NOISE_STEP:
        return {"ok": False, "code": "noise",
                "why": "读回相邻像素平均跳变 %.1f（≥ %.0f）：噪点/花屏，不是 clear 的纯红"
                       % (step, PROBE_NOISE_STEP), "stats": stats}
    if mean_r >= PROBE_MIN_RED and margin >= PROBE_MIN_MARGIN:
        return {"ok": True, "code": "ok",
                "why": "纯红 clear 读回 R 均值 %.0f，比 G/B 高 %.0f" % (mean_r, margin), "stats": stats}
    return {"ok": False, "code": "not_red",
            "why": "读回不是 clear 的纯红：mean=(%.0f,%.0f,%.0f)，R 只高 %.0f（< %.0f）"
                   % (mean_r, mean_g, mean_b, margin, PROBE_MIN_MARGIN), "stats": stats}


def _offscreen_read(w, h, clear, draw=None):
    """离屏 FBO 的唯一读回实现：建 → clear →（可选 draw）→ 读回 → free。

    探针（8×8 纯红）、视口捕获（draw_view3d）与 selftest（96×54）都走这里：读回形态只有一份，
    不会三处各写一遍然后慢慢漂移。
    """
    import gpu
    off = gpu.types.GPUOffScreen(int(w), int(h))
    try:
        with off.bind():
            gpu.state.active_framebuffer_get().clear(color=clear, depth=1.0)
            if draw is not None:
                draw(off)
            return bytes(memoryview(off.texture_color.read()))
    finally:
        try:
            off.free()
        except Exception:
            pass


def _probe_gpu():
    """真跑一次「清屏 → clear 纯红 → 读回」（抛错由 readback_probe 收成 probe_error）。"""
    try:
        import gpu
        gpu.init()
    except Exception:
        pass
    return _hook("_offscreen_read", _offscreen_read)(PROBE_SIZE, PROBE_SIZE, (1.0, 0.0, 0.0, 1.0)), PROBE_SIZE, PROBE_SIZE


def readback_cache_get():
    """进程级探针缓存的只读快照（还没有结论 → None）。"""
    hit = _READBACK_CACHE.get("verdict")
    return dict(hit) if hit else None


def readback_cache_clear():
    """清空进程级探针缓存（换了 GPU / GL 上下文后强制重探）。"""
    _READBACK_CACHE.clear()


def readback_probe(run=None, cache=None, force=False):
    """首次真跑一次探针，结果按进程缓存 → {ok, code, why, stats, ms, cached}。

    run / cache 可注入（单测用）：run() → (rgba, w, h)，默认 _probe_gpu。
    probe_error（探针自己跑不起来，例如还没有 GL 上下文）**不缓存** —— 那是"未知"而不是
    "读回坏了"，把整个进程钉死会误伤等一下就能用的 GUI；重试成本是 8×8 一次读写。
    """
    store = _READBACK_CACHE if cache is None else cache
    hit = store.get("verdict")
    if hit is not None and not force:
        out = dict(hit)
        out["cached"] = True
        return out
    t0 = time.perf_counter()
    try:
        rgba, w, h = (run or _hook("_probe_gpu", _probe_gpu))()
    except Exception as e:
        verdict = {"ok": False, "code": "probe_error",
                   "why": "读回探针自身抛错：%s: %s" % (type(e).__name__, e), "stats": None}
    else:
        verdict = _hook("readback_verdict", readback_verdict)(rgba, w, h)
    out = dict(verdict)
    out["ms"] = int((time.perf_counter() - t0) * 1000)
    out["cached"] = False
    if out.get("code") != "probe_error":
        store["verdict"] = dict(out)
    return out


def fallback_for(mode, probe=None, err=None):
    """纯函数：该不该降级到 render.opengl，以及降级原因（写进回执 fallback_from）。

    err 非空 = 离屏路径抛了异常（老行为，保下来）；probe 不可信 = 静默花屏（#14 新增）。
    mode=render 是兜底终点，无论如何都不再降级（防环）；语义错误（PANO/没相机）由
    调用方先判掉，不进这里。
    """
    name = str(mode or "").lower()
    if name == "render":
        return {"fallback": False, "reason": None}
    if err:
        return {"fallback": True, "reason": "%s_error: %s" % (name, err)}
    if probe is not None and not probe.get("ok", True):
        return {"fallback": True, "reason": "readback_probe:%s — %s" % (probe.get("code"), probe.get("why"))}
    return {"fallback": False, "reason": None}
