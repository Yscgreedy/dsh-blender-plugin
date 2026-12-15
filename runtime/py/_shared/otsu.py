# -*- coding: utf-8 -*-
"""Otsu 阈值（全仓唯一实现，纯 numpy，不 import bpy）。

四处调用方（shapesolve / imgtools / qc / visualreport）原先各写了一份类间方差公式：
shapesolve 用 `argmax`，在干净双峰图上会落到平台最左端（阈值≈0 ⇒ 掩膜全空/全满）；
qc / visualreport / imgtools 各自用不同的 bins 与取点口径。这里收敛成一份，
差异（bins / 值域 / 空默认 / 是否 clip）全部参数化。

取点口径：**并列平台取中位 bin 中心**（CHANGELOG 记过的平台 bug）。空输入、
无对比（常数图 / 全部落在单一 bin）一律返回 empty_default（可为 None，由调用方决定语义）。
"""
import numpy as np


def otsu_threshold(
    vals,
    *,
    bins: int = 256,
    value_range: tuple[float, float] = (0.0, 1.0),
    empty_default: float | None = 0.5,
    clip: bool = False,
) -> float | None:
    """返回 Otsu 阈值（bin 中心）；空输入 / 无对比返回 empty_default。"""
    arr = np.asarray(vals, dtype=np.float64).ravel()
    if arr.size == 0:
        return empty_default
    if clip:
        arr = np.clip(arr, value_range[0], value_range[1])
    if float(arr.max()) - float(arr.min()) <= 1e-12:
        return empty_default
    hist, edges = np.histogram(arr, bins=bins, range=value_range)
    total = float(hist.sum())
    if total <= 0 or int(np.count_nonzero(hist)) <= 1:
        return empty_default
    p = hist.astype(np.float64) / total
    omega = np.cumsum(p)
    bin_centers = 0.5 * (edges[:-1] + edges[1:])
    mu = np.cumsum(p * bin_centers)
    mu_t = float(mu[-1])
    denom = np.maximum(omega * (1.0 - omega), 1e-12)
    sigma = (mu_t * omega - mu) ** 2 / denom
    mx = float(np.nanmax(sigma))
    ties = np.nonzero(sigma >= mx - 1e-12)[0]
    k = int(ties[len(ties) // 2]) if len(ties) else (bins // 2)
    return float(bin_centers[k])
