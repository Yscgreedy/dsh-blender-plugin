# -*- coding: utf-8 -*-
"""geometry 域共享的参数校验（唯一实现）。

为什么单独一个文件：num / flag 这类校验在 geo.py / mesh_fix.py / topo.py 里各自抄过
（num 已经是第 6 份）。两个模块同属 geometry 域，域内共享一个实现不违反「跨域走 kernel port」，
也避免第 7 份再长出来。加载方式与 geo_impl/units.py 一致：geo.py 按 __file__（或 kernel_boot_path）
定位本文件并 exec，再把命名空间注入 geo_impl/topo.py（以及 mesh_fix.py）。

口径（与各调用点原来的实现逐字一致）：
  * num / integer：None 走 default，缺 default 必填；布尔被拒（Python 里 True 是 1）；NaN/Inf 直接拒；
  * flag：只认真布尔（字符串 yes 或 1 都不算）；
  * sum_stats：多对象回执的 before/after 汇总（只累加 int，bool 不算数字）。
"""
import math


def num(value, name, lo=None, hi=None, default=None):
    """数值校验：类型/有限性/上下限；None 取 default，没有 default 就是必填。"""
    if value is None:
        if default is None:
            raise ValueError("%s 必填" % name)
        return float(default)
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("%s 需要数字，收到 %r" % (name, value))
    out = float(value)
    if not math.isfinite(out):
        raise ValueError("%s 必须是有限数（NaN/Inf 会写坏 .blend）" % name)
    if lo is not None and out < lo:
        raise ValueError("%s=%g 小于下限 %g" % (name, out, lo))
    if hi is not None and out > hi:
        raise ValueError("%s=%g 大于上限 %g" % (name, out, hi))
    return out


def integer(value, name, lo=None, hi=None, default=None):
    """整数校验：先走 num，再拒掉非整数值（2.5 直接报，不做静默截断）。"""
    out = num(value, name, lo, hi, default)
    if out != int(out):
        raise ValueError("%s 需要整数，收到 %r" % (name, value))
    return int(out)


def flag(value, name, default=False):
    """布尔校验：只认 True/False；字符串或数字会被拒（避免把 yes 当开关）。"""
    if value is None:
        return bool(default)
    if isinstance(value, bool):
        return value
    raise ValueError("%s 需要布尔（true/false），收到 %r" % (name, value))


def sum_stats(rows):
    """把多对象回执的 before/after 统计按字段累加（只累加 int；bool 不算数字）。"""
    total = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        for key, value in row.items():
            if isinstance(value, bool) or not isinstance(value, int):
                continue
            total[key] = total.get(key, 0) + value
    return total
