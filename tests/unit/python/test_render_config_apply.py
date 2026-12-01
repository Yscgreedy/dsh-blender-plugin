# -*- coding: utf-8 -*-
"""issue #19（抽取阶段）：结构化 render 配置的落地行为（伪 bpy 单测）。

完整行为对拍在 tests/unit/js/render-config-equivalence.test.ts（12 个 fixture 用例，比对
「落到 bpy 的设置 + DSH_RENDER 回执 + 退出码」）。这里补三条最容易在重构里被改坏的语义：
EEVEE 跨版本别名、GPU 可用/不可用两条设备路径、camera 三态里的 true。

失败显性化（DSH_RENDER_ERROR / 非零退出 / fail-closed）在 19b 才加，这里不测。
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
HELPERS = ROOT / "tests" / "helpers"
for path in (str(HELPERS), str(ROOT)):
    if path not in sys.path:
        sys.path.insert(0, path)

import fake_bpy  # noqa: E402

MODULE_PATH = ROOT / "runtime" / "py" / "render" / "config_impl" / "apply.py"


def _load():
    import importlib.util

    spec = importlib.util.spec_from_file_location("dsh_render_config_apply", MODULE_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


CFG = _load()


def _config(**over):
    base = {
        "version": 1,
        "engine": None,
        "engine_requested": False,
        "resolution": None,
        "samples": None,
        "device": "auto",
        "compute_device_type": "",
        "format": None,
        "output": None,
        "camera": None,
    }
    base.update(over)
    return base


def _receipt(capsys):
    for line in reversed(capsys.readouterr().out.splitlines()):
        if line.startswith("DSH_RENDER "):
            return json.loads(line[len("DSH_RENDER "):])
    raise AssertionError("没有 DSH_RENDER 回执")


def test_engine_alias_switches_name_without_new_failure(capsys):
    render = fake_bpy.FakeRender(accepted_engines=("CYCLES", "BLENDER_EEVEE_NEXT"))
    scene = fake_bpy.FakeScene(render=render)
    CFG.apply_render_config(
        _config(engine="BLENDER_EEVEE", engine_requested=True, samples=32),
        scene,
        fake_bpy.FakeData(),
        "4.2.0 LTS",
        (4, 2, 0),
        fake_bpy.prefs_for(gpu=False),
    )
    assert render.engine == "BLENDER_EEVEE_NEXT"
    receipt = _receipt(capsys)
    assert receipt["engine_alias"] == "BLENDER_EEVEE_NEXT"
    assert receipt["engine_requested_value"] == "BLENDER_EEVEE"
    assert any(w.startswith("engine_alias") for w in receipt["warnings"])
    assert scene.eevee.taa_render_samples == 32


def test_gpu_paths_bind_optix_or_fall_back_with_warning(capsys):
    prefs = fake_bpy.prefs_for(gpu=True)
    CFG.apply_render_config(
        _config(engine="CYCLES", engine_requested=True, device="gpu", compute_device_type="OPTIX"),
        fake_bpy.FakeScene(),
        fake_bpy.FakeData(),
        "4.2.0 LTS",
        (4, 2, 0),
        prefs,
    )
    receipt = _receipt(capsys)
    assert receipt["compute_device_type"] == "OPTIX"
    assert receipt["devices_used"] == ["RTX 4060"]
    assert receipt["scene_device"] == "GPU"
    assert receipt["fell_back_to_cpu"] is False

    CFG.apply_render_config(
        _config(engine="CYCLES", engine_requested=True, device="gpu"),
        fake_bpy.FakeScene(),
        fake_bpy.FakeData(),
        "4.2.0 LTS",
        (4, 2, 0),
        fake_bpy.prefs_for(gpu=False),
    )
    receipt = _receipt(capsys)
    assert receipt["fell_back_to_cpu"] is True
    assert receipt["scene_device"] == "CPU"
    assert any(w.startswith("gpu_unavailable") for w in receipt["warnings"])


def test_camera_true_keeps_scene_camera(capsys):
    scene = fake_bpy.FakeScene(camera=fake_bpy.FakeCamera("Keep"))
    CFG.apply_render_config(
        _config(camera=True),
        scene,
        fake_bpy.FakeData(["Keep"]),
        "4.2.0 LTS",
        (4, 2, 0),
        fake_bpy.prefs_for(gpu=False),
    )
    assert scene.camera.name == "Keep"
    _receipt(capsys)
