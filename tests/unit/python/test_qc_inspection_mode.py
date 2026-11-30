# -*- coding: utf-8 -*-
"""mode="inspection"（v3.3.1：坑六"白对白看不见形体"的默认装置）—— 纯逻辑测试。

不接真 Blender：驱动真实的 _qv_prepare → _qv_views → _qv_vlist → _qv_parts 管线，
断言装置参数**真的进了渲染计划**（vlist + inspection plan），以及非法 mode、inspection 下
无效的既有参数会被拒（而不是静默忽略）。

honest_limits：像素级效果（灰底是否 118、阴影边缘是否硬、明暗交界线落在哪条棱上）只能在
真 Blender 里出图后判 —— 本文件只钉参数与回执结构，不假装像素级已经验过。
"""
import ast
import importlib
import json
import pathlib
import sys
import types

import pytest

from bpy_stub import install as install_bpy_stub

ROOT = pathlib.Path(__file__).resolve().parents[3]
RUNTIME_PY = ROOT / "runtime" / "py"
KIT = RUNTIME_PY / "core" / "kit.py"


def _boot_kernel():
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules["dsh_rt_kernel"] = kernel
    with open(KIT, encoding="utf-8") as fh:
        exec(compile(fh.read(), str(KIT), "exec"), {})


@pytest.fixture(scope="module")
def qc_impl():
    install_bpy_stub()
    saved = sys.modules.get("dsh_rt_kernel")
    _boot_kernel()
    for name in [name for name in sys.modules if name == "render" or name.startswith("render.")]:
        del sys.modules[name]
    sys.path.insert(0, str(RUNTIME_PY))
    try:
        yield importlib.import_module("render.qc_render_impl")
    finally:
        sys.path.remove(str(RUNTIME_PY))
        if saved is None:
            sys.modules.pop("dsh_rt_kernel", None)
        else:
            sys.modules["dsh_rt_kernel"] = saved


def _plan(qc_impl, tmp_path, **args):
    """跑 _qv_prepare/_qv_views/_qv_vlist/_qv_parts：返回 (st, 早退回执字典|None)。"""
    st = {"a": dict(args, outdir=str(tmp_path))}
    out = qc_impl._qv_prepare(st)
    if out is not None:
        return None, json.loads(out)
    for step in (qc_impl._qv_views, qc_impl._qv_vlist, qc_impl._qv_parts):
        out = step(st)
        assert out is None, out
    return st, None


def test_mode_parsing_three_modes_and_aliases(qc_impl):
    parse = qc_impl.parse_render_mode
    assert parse({})["mode"] == "views"
    assert parse({"parts_color": True})["mode"] == "parts_color"
    assert parse({"mode": "inspection"})["mode"] == "inspection"
    assert parse({"mode": "INSPECT"})["mode"] == "inspection"          # 拼写容错
    assert parse({"mode": "parts-color"})["mode"] == "parts_color"     # 老拼写不许失效
    assert parse({"mode": "views"})["mode_explicit"] is True
    assert parse({"mode": "inspection"})["mode_requested"] == "inspection"


def test_invalid_mode_is_invalid_params_with_all_three_legal_values(qc_impl, tmp_path):
    out = qc_impl.parse_render_mode({"mode": "inspector"})
    assert out["ok"] is False
    assert out["code"] == "invalid_params"
    assert out["valid_modes"] == ["views", "parts_color", "inspection"]
    for legal in ("views", "parts_color", "inspection"):
        assert legal in out["error"]
    # 走管线同样早退（不进渲染）：旧行为是静默当 views 渲一批图、回执照抄错字符串
    st, early = _plan(qc_impl, tmp_path, mode="inspector")
    assert st is None
    assert early["ok"] is False and early["code"] == "invalid_params"
    assert early["valid_modes"] == ["views", "parts_color", "inspection"]


def test_inspection_plan_has_both_cameras_lights_and_grey_background(qc_impl, tmp_path):
    st, early = _plan(qc_impl, tmp_path, mode="inspection", res=[320, 240], tag="qcinsp")
    assert early is None, early
    assert st["mode"] == "inspection"
    assert st["views_from"] == "inspection"
    assert st["requested_count"] == 2

    # ---- 两个机位：渲染计划（vlist 就是逐张渲染的输入）
    vlist = st["vlist"]
    assert [v["name"] for v in vlist] == ["insp_front34", "insp_side"]
    front, side = vlist
    assert (front["az"], front["el"], front["lens"], front["ortho"]) == (-45.0, 20.0, 85.0, False)
    assert (side["az"], side["el"], side["lens"], side["ortho"]) == (0.0, 10.0, 85.0, False)
    assert [v["res"] for v in vlist] == [[320, 240], [320, 240]]
    assert all(v["_source"] == "inspection" for v in vlist)
    assert all(v.get("purpose") for v in vlist), "每张图都必须带用途标签"

    # ---- 背景与灯光：装置参数必须进计划（不是写在 help 里就算）
    plan = st["inspection"]
    bg = plan["background"]
    assert bg["srgb"] == [118, 118, 118] and bg["srgb_hex"] == "#767676"
    assert bg["linear"] == 0.18 and bg["ambient_linear"] == 0.05
    assert bg["film_transparent"] is False, "灰底必须留下来（alpha 会顶掉背景）"
    sun = plan["lights"]
    assert (sun["type"], sun["count"]) == ("SUN", 1)
    assert (sun["world_az_deg"], sun["el_deg"]) == (-135.0, 45.0)
    assert (sun["energy_w_m2"], sun["angle_deg"]) == (4.0, 0.5)
    assert sun["follows_camera"] is False, "灯是世界固定的：两机位阴影方向必须一致"
    assert sun["hides_scene_lights"] is True, "单侧硬阴影要求场景灯被临时屏蔽"
    assert plan["naming"] == "<outdir>/<tag>_<view>.png"
    # 回执里的机位 == 渲染计划里的机位（同一份数据，不是两套）
    assert [c["name"] for c in plan["cameras"]] == [v["name"] for v in vlist]
    assert [c["az"] for c in plan["cameras"]] == [v["az"] for v in vlist]

    # ---- parts_color 在这一模式下是关的（不是悄悄也跑一遍）
    assert st["parts_info"]["enabled"] is False
    assert st["parts_info"]["mode"] == "inspection"


@pytest.mark.parametrize("bad", [
    {"parts_color": True},
    {"parts_flat": True},
    {"parts_group_by": "object"},
    {"parts_palette": [[255, 0, 0]]},
    {"parts_legend": "x.txt"},
    {"views": ["front"]},
    {"catalog_ortho": True},
    {"view_order": "request"},
    {"strict_views": True},
    {"lights": {"key": 3}},
    {"lights_mode": "add"},
    {"film_transparent": True},
])
def test_inspection_rejects_ineffective_params_instead_of_ignoring(qc_impl, tmp_path, bad):
    st, early = _plan(qc_impl, tmp_path, mode="inspection", **bad)
    assert st is None, "inspection 下无效的参数必须报错，不许静默忽略"
    assert early["ok"] is False and early["code"] == "invalid_params"
    keys = [c["key"] for c in early["conflicts"]]
    assert keys == list(bad.keys())
    assert early["valid_modes"] == ["views", "parts_color", "inspection"]


@pytest.mark.parametrize("harmless", [{"film_transparent": 0}, {"parts_flat": 0}, {"parts_color": False},
                                     {"lights": False}, {"views": []}])
def test_inspection_treats_json_falsy_as_not_passed(qc_impl, tmp_path, harmless):
    # JSON 里的 0/false/[] 等于"没传"，不该被当成冲突（否则 film_transparent=0 会被误拒）
    st, early = _plan(qc_impl, tmp_path, mode="inspection", **harmless)
    assert early is None, early
    assert st["mode"] == "inspection"


def test_inspection_accepts_the_global_qc_params(qc_impl, tmp_path):
    st, early = _plan(qc_impl, tmp_path, mode="inspection", res=[256, 256], samples=16,
                      tag="qcinsp", engine="eevee", view_transform="Standard", lock=False,
                      budget_s=30, outdir=str(tmp_path))
    assert early is None, early
    assert st["mode"] == "inspection"
    assert st["base_res"] == [256, 256]
    assert st["tag"] == "qcinsp"
    assert st["scope_warnings"] == [], st["scope_warnings"]


def test_scene_step_does_not_clobber_the_inspection_plan():
    """_qv_scene 的 finally 会把 locals 全部写回 st —— 局部变量不能叫 inspection。

    踩过一次：_qv_scene 里「inspection = (mode == ...)」被 finally 写回 st，
    把 st["inspection"]（装置计划 dict）覆盖成 True，回执组装时 (plan).get("lights") 直接抛。
    """
    src = (ROOT / "runtime" / "py" / "render" / "qc_render_impl" / "views_render.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    scene = next(n for n in ast.walk(tree)
                 if isinstance(n, ast.FunctionDef) and n.name == "_qv_scene")
    assigned = {n.id for n in ast.walk(scene) if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)}
    assert "inspection" not in assigned


def test_entry_and_jsonl_line_carry_mode_and_purpose(qc_impl, tmp_path):
    emit = importlib.import_module("render.qc_render_impl.views_render")._qv_emit
    spec = qc_impl.inspection_view_specs()[0]
    png = tmp_path / "qcinsp_insp_front34.png"
    png.write_bytes(b"\x89PNG\r\n")
    jsonl = tmp_path / "render_views.jsonl"
    entry = {"view": spec["name"], "frame": {}}
    st = {"a": {"mode": "inspection"}, "catalog_ortho": False, "entries": [], "entry": entry,
          "jsonl": str(jsonl), "legend_txt": "", "lines": [], "lock_line": {},
          "parts_enabled": False, "parts_flat": False, "parts_rows": [], "path": str(png),
          "v": spec, "vt_used": "Standard", "mode": "inspection"}
    assert emit(st) is None
    assert entry["mode"] == "inspection"
    assert entry["purpose"] == spec["purpose"]
    line = json.loads(jsonl.read_text(encoding="utf-8").strip())
    assert line["mode"] == "inspection"
    assert line["purpose"] == spec["purpose"]
    # views 模式照旧：mode 有，purpose 没有（不凭空给非 inspection 的图编用途）
    entry2 = {"view": "front", "frame": {}}
    st2 = dict(st, entry=entry2, v={"name": "front", "az": -90.0, "el": 0.0}, lines=[], entries=[],
               jsonl=str(tmp_path / "render_views2.jsonl"), mode="views")
    assert emit(st2) is None
    assert entry2["mode"] == "views"
    assert "purpose" not in entry2
