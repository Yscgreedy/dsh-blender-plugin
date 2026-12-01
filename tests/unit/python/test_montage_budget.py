# -*- coding: utf-8 -*-
"""图像像素预算（montage_impl/budget.py）的纯算术单测：不 import bpy、不读盘、不建场景。

为什么单测盯着这里：预算判据决定"送进视觉编码器的每一格还剩多少像素"。算错了不会抛异常，
只会让拼图/报告静默超预算、被供应商二次重采样 —— 现场表现是"图糊了但没人知道为什么"。
所以这里钉三件事：默认口径、两个约束（面积 + 长边）怎么取小、布局求解的策略顺序。

口径（与 runtime/config-image.ts、docs/证据分级与读图纪律.md §8 同源）：
  · 默认 1690000 px（=1300×1300）/ 长边 1300；
  · assess 的 scale = min(1, sqrt(max_px/px), max_edge/长边) —— **两个约束取小**：
    1284×2584 的 scale 是长边闸的 0.5031，不是面积闸的 0.7137；
  · fit_layout 的顺序：原样 ok → 单张内缩 tile（≥70% 请求值）shrunk → 拆 parts（保大 tile）
    → unsatisfiable。"预算小"不等于"不可满足"：单格地板 172×194 = 33368 px 还放得下时只拆不缩。

改这里的断言前先看 budget.py 的真实输出：预算数字一旦被测试"放宽"到随便过，超预算就再也
发现不了了。
"""
import importlib.util
import math
import os

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
BUDGET_PY = os.path.join(ROOT, "runtime", "py", "render", "montage_impl", "budget.py")


def _load_budget():
    """按**文件路径**加载（与 montage.py 的 _budget() 同一手法）。

    Blender 里模块是 exec 注入的、pytest 里是 direct import，包名两种都不保证存在；
    __file__ 两种都可靠，所以这里也只认路径。
    """
    assert os.path.isfile(BUDGET_PY), "预算模块不在：%s" % BUDGET_PY
    spec = importlib.util.spec_from_file_location("dsh_test_render_budget", BUDGET_PY)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


BUDGET = _load_budget()


def _assert_rel(got, want, what, tol=1e-3):
    """相对误差断言：scale / effective_edge 都是舍入过的浮点，不能按 == 比。"""
    assert float(want) > 0
    rel = abs(float(got) - float(want)) / float(want)
    assert rel <= tol, "%s 偏了 %.5f（got %r，want %r，容差 %r）" % (what, rel, got, want, tol)


def _assert_within_cap(lay):
    """fit_layout 的硬合同：回执里的 width/height 必须真装得进它自己报的预算。"""
    assert lay["px"] == lay["width"] * lay["height"], lay
    assert lay["px"] <= lay["max_px"], lay
    assert max(lay["width"], lay["height"]) <= lay["max_edge"], lay
    assert lay["tile"] >= BUDGET.MIN_TILE, lay
    assert lay["parts"] >= 1 and lay["per_part"] >= 1, lay


# ────────────────────────────── resolve_budget：显式 → env → 默认 ──────────────────────────────
def test_resolve_budget_defaults_match_the_deepseek_profile():
    bud = BUDGET.resolve_budget(env={})
    assert (bud["max_px"], bud["max_edge"]) == (1690000, 1300)
    assert bud["source"] == {"max_px": "default", "max_edge": "default"}
    assert (BUDGET.DEFAULT_MAX_PX, BUDGET.DEFAULT_MAX_EDGE) == (1690000, 1300)
    assert BUDGET.MIN_TILE == 160        # 再小就认不出格内内容，宁可拆 parts


def test_resolve_budget_takes_env_overrides_and_falls_back_on_garbage():
    bud = BUDGET.resolve_budget(env={"DSH_BLENDER_IMAGE_MAX_PX": "500000",
                                     "DSH_BLENDER_IMAGE_MAX_EDGE": "900"})
    assert (bud["max_px"], bud["max_edge"]) == (500000, 900)
    assert bud["source"] == {"max_px": "env", "max_edge": "env"}
    assert BUDGET.resolve_budget(env={"DSH_BLENDER_IMAGE_MAX_PX": " 1200 "})["max_px"] == 1200
    for junk in ("abc", "0", "-5", "", "1e", None):
        bad = BUDGET.resolve_budget(env={"DSH_BLENDER_IMAGE_MAX_PX": junk,
                                         "DSH_BLENDER_IMAGE_MAX_EDGE": junk})
        assert (bad["max_px"], bad["max_edge"]) == (1690000, 1300), junk
        assert bad["source"] == {"max_px": "default", "max_edge": "default"}, junk


def test_resolve_budget_prefers_explicit_args_over_env():
    bud = BUDGET.resolve_budget(max_px=800000,
                                env={"DSH_BLENDER_IMAGE_MAX_PX": "500000",
                                     "DSH_BLENDER_IMAGE_MAX_EDGE": "900"})
    assert bud["max_px"] == 800000 and bud["source"]["max_px"] == "arg"
    assert bud["max_edge"] == 900 and bud["source"]["max_edge"] == "env"


def test_resolve_budget_reads_os_environ_when_env_is_not_given():
    keys = ("DSH_BLENDER_IMAGE_MAX_PX", "DSH_BLENDER_IMAGE_MAX_EDGE")
    saved = {k: os.environ.get(k) for k in keys}
    try:
        os.environ["DSH_BLENDER_IMAGE_MAX_PX"] = "777000"
        os.environ.pop("DSH_BLENDER_IMAGE_MAX_EDGE", None)
        bud = BUDGET.resolve_budget()
        assert (bud["max_px"], bud["max_edge"]) == (777000, 1300)
        assert bud["source"] == {"max_px": "env", "max_edge": "default"}
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


# ────────────────────────────── assess：面积闸 + 长边闸取小 ──────────────────────────────
def test_assess_accepts_a_square_that_sits_under_the_cap():
    got = BUDGET.assess(1280, 1280, env={})
    assert (got["width"], got["height"]) == (1280, 1280)
    assert got["px"] == 1638400 <= got["max_px"] == 1690000
    assert got["fits"] is True
    assert got["scale"] == 1.0
    assert got["effective_edge"] == 1280


def test_assess_is_inclusive_exactly_at_the_cap():
    assert BUDGET.assess(1300, 1300, env={})["fits"] is True
    assert BUDGET.assess(1300, 1299, env={})["fits"] is True
    # 面积刚过线、或长边刚过线都算不合规（判据是 <=，不是 <）
    assert BUDGET.assess(1301, 1300, env={})["fits"] is False
    assert BUDGET.assess(1300, 1301, env={})["fits"] is False


def test_assess_reports_the_tighter_of_area_and_long_edge():
    got = BUDGET.assess(1284, 2584, env={})
    assert (got["width"], got["height"]) == (1284, 2584)
    assert got["px"] == 3317856
    assert got["fits"] is False
    area_scale = math.sqrt(1690000 / 3317856.0)     # 0.7137：只按面积该缩到这里
    edge_scale = 1300 / 2584.0                      # 0.5031：长边闸更狠
    _assert_rel(got["scale"], edge_scale, "assess.scale")
    assert got["scale"] < area_scale
    assert got["effective_edge"] == 1300


def test_assess_uses_the_area_scale_when_the_edge_does_not_bind():
    got = BUDGET.assess(1284, 2584, max_edge=10 ** 6, env={})
    assert got["fits"] is False
    _assert_rel(got["scale"], math.sqrt(1690000 / 3317856.0), "assess.scale（面积闸）")
    assert 0 < got["effective_edge"] <= 2584
    _assert_rel(got["effective_edge"], 2584 * got["scale"], "effective_edge", 2e-3)


# ────────────────────────────── fit_layout：ok / shrunk / split / unsatisfiable ──────────────────────────────
def test_fit_layout_keeps_the_six_tile_geometry_unchanged():
    """6 格 / tile=420 是旧行为的锚点：列数规则、W/H、px 必须逐位不变。"""
    lay = BUDGET.fit_layout(6, 420, env={})
    cols = min(6, max(1, 1700 // (420 + 8)))        # 旧列数规则：总宽收敛到 ≤1700
    rows = -(-6 // cols)                            # ceil(6/cols)
    assert (cols, rows) == (3, 2)
    assert lay["reason"] == "ok", lay
    assert (lay["tile"], lay["cols"], lay["rows"]) == (420, cols, rows), lay
    assert (lay["width"], lay["height"]) == (cols * 420 + (cols + 1) * 6,
                                             rows * 420 + (rows + 1) * 6 + 22), lay
    assert (lay["width"], lay["height"]) == (1284, 880), lay
    assert lay["px"] == 1284 * 880 == 1129920, lay
    assert lay["parts"] == 1 and lay["per_part"] == 6, lay
    assert lay["fits"] is True, lay
    _assert_within_cap(lay)


def test_fit_layout_shrinks_tile_just_enough_to_keep_one_sheet():
    # 9 格只差 6px 就超长边，所以只缩 4px；12/16 格按同一策略缩到合规为止（仍是**一张**）
    cases = [
        (9, dict(tile=416, cols=3, rows=3, width=1272, height=1294, px=1645968)),
        (12, dict(tile=316, cols=4, rows=3, width=1294, height=994, px=1286236)),
        (16, dict(tile=312, cols=4, rows=4, width=1278, height=1300, px=1661400)),
    ]
    for n, want in cases:
        lay = BUDGET.fit_layout(n, 420, env={})
        assert lay["reason"] == "shrunk", (n, lay)
        assert lay["parts"] == 1 and lay["per_part"] == n, (n, lay)
        assert max(BUDGET.MIN_TILE, int(420 * BUDGET.KEEP_RATIO)) <= lay["tile"] <= 420, (n, lay)
        for key in ("tile", "cols", "rows", "width", "height", "px"):
            assert lay[key] == want[key], (n, key, lay[key], want[key])
        _assert_within_cap(lay)


def test_fit_layout_splits_into_parts_when_one_sheet_cannot_fit():
    # 40000 px 还放得下单格地板（172×194=33368）→ 结论是"拆"，不是"不可满足"
    lay = BUDGET.fit_layout(16, 420, max_px=40000, env={})
    assert lay["reason"] == "split", lay
    assert lay["parts"] == 16 and lay["per_part"] == 1, lay
    assert lay["n"] == 1, lay            # 回执里的 width/height 是**每片**的尺寸
    assert lay["fits"] is True, lay
    _assert_within_cap(lay)
    assert lay["px"] <= lay["max_px"] == 40000


def test_fit_layout_reports_unsatisfiable_below_the_floor_tile():
    floor_w = BUDGET.MIN_TILE + 2 * BUDGET.PAD
    floor_h = BUDGET.MIN_TILE + 2 * BUDGET.PAD + BUDGET.LEGEND_H
    assert (floor_w, floor_h) == (172, 194)          # 单格地板
    assert 20000 < floor_w * floor_h                 # 前提：预算比"一格一张"还小
    lay = BUDGET.fit_layout(16, 420, max_px=20000, env={})
    assert lay["reason"] == "unsatisfiable", lay
    assert lay["fits"] is False, lay
    assert lay["tile"] == BUDGET.MIN_TILE, lay
    assert (lay["width"], lay["height"]) == (floor_w, floor_h), lay
    assert lay["px"] == floor_w * floor_h == 33368, lay
    assert lay["px"] > lay["max_px"] == 20000, lay


def test_fit_layout_honours_the_long_edge_even_with_a_huge_area_budget():
    # 4 格 / 420 拼出来是 1710 宽（1.7M 级预算下"面积"根本不拦，只有长边拦）
    assert 4 * 420 + 5 * 6 == 1710 > 600
    lay = BUDGET.fit_layout(4, 420, max_px=10_000_000, max_edge=600, env={})
    assert lay["max_px"] == 10_000_000 and lay["max_edge"] == 600, lay
    assert max(lay["width"], lay["height"]) <= 600, lay
    assert lay["px"] <= 10_000_000, lay
    assert lay["fits"] is True, lay
    assert lay["reason"] in ("shrunk", "split"), lay
    _assert_within_cap(lay)


def test_fit_layout_respects_an_explicit_column_count():
    lay = BUDGET.fit_layout(6, 420, cols=2, env={})
    assert (lay["cols"], lay["tile"], lay["rows"]) == (2, 416, 3), lay
    assert (lay["width"], lay["height"]) == (850, 1294), lay
    assert lay["reason"] == "shrunk" and lay["parts"] == 1, lay
    _assert_within_cap(lay)


def test_fit_layout_honours_an_env_override_of_the_budget():
    lay = BUDGET.fit_layout(6, 420, env={"DSH_BLENDER_IMAGE_MAX_EDGE": "1000"})
    assert lay["max_edge"] == 1000 and lay["max_px"] == 1690000, lay
    assert max(lay["width"], lay["height"]) <= 1000, lay
    assert (lay["tile"], lay["width"], lay["height"]) == (324, 996, 688), lay
    assert lay["reason"] == "shrunk" and lay["fits"] is True, lay


# ────────────────────────────── grow：默认把每格长到预算上限（不是只会缩）──────────────────────────────
# 为什么要钉：只会缩的布局会白扔预算 —— 4 视图按旧规则是 3+1 的 1284×880 = 1.13M，
# 而 1.69M 放得下 2×2 的 630 px 格（1278×1300 = 1.66M）。格内可读性 ≈ tile，
# 所以"用满预算"直接影响"这一格还能不能看出穿模/倒角"。
def test_fit_layout_grows_a_four_view_sheet_to_the_budget():
    lay = BUDGET.fit_layout(4, 420, grow=True)
    _assert_within_cap(lay)
    assert lay["reason"] == "grown", lay
    assert (lay["tile"], lay["cols"], lay["width"], lay["height"]) == (630, 2, 1278, 1300), lay
    assert lay["px"] == 1661400, lay
    old = BUDGET.fit_layout(4, 420)
    assert old["tile"] == 420 and old["px"] == 1129920, old
    # 同一份预算下，grow 让每格线性分辨率高 50%
    _assert_rel(lay["tile"] / float(old["tile"]), 1.5, "grow ratio", tol=1e-2)


def test_fit_layout_grows_three_and_six_tiles_without_breaking_the_cap():
    three = BUDGET.fit_layout(3, 420, grow=True)
    _assert_within_cap(three)
    assert (three["tile"], three["cols"]) == (630, 2), three
    six = BUDGET.fit_layout(6, 420, grow=True)
    _assert_within_cap(six)
    # 6 格被长边闸顶死：425 已接近上限，再长就 1300+ 了
    assert (six["tile"], six["cols"]) == (425, 3), six
    assert max(six["width"], six["height"]) <= 1300, six


def test_fit_layout_grow_is_bounded_by_the_source_resolution():
    # 源帧只有 300 px 长边时，长到 630 只是把像素拉大（放大 ≠ 细节）
    lay = BUDGET.fit_layout(4, 420, grow=True, source_edge=300)
    _assert_within_cap(lay)
    assert lay["tile"] == 300, lay
    assert lay["cols"] == 2, lay


def test_fit_layout_grow_respects_an_explicit_column_count():
    lay = BUDGET.fit_layout(4, 420, cols=1, grow=True)
    _assert_within_cap(lay)
    assert lay["cols"] == 1 and lay["tile"] == 312, lay


def test_fit_layout_grow_still_splits_when_one_sheet_cannot_hold_everything():
    lay = BUDGET.fit_layout(16, 420, grow=True, max_px=400000)
    _assert_within_cap(lay)
    assert lay["reason"] == "split" and lay["parts"] == 2, lay


def test_fit_layout_grow_never_returns_a_tile_below_the_floor():
    # 预算紧到地板 tile 都放不下时，grow 不能返回 <MIN_TILE 的格子，要走 split
    for n in (1, 2, 3, 4):
        lay = BUDGET.fit_layout(n, 420, grow=True, max_px=90000)
        _assert_within_cap(lay)
        assert lay["tile"] >= BUDGET.MIN_TILE, (n, lay)
