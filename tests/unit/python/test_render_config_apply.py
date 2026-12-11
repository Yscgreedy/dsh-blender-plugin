# -*- coding: utf-8 -*-
"""issue #19（抽取阶段）：结构化 render 配置的落地行为（伪 bpy 单测）。

完整行为对拍在 tests/unit/js/render-config-equivalence.test.ts（12 个 fixture 用例，比对
「落到 bpy 的设置 + DSH_RENDER 回执 + 退出码」）。这里补三条最容易在重构里被改坏的语义：
EEVEE 跨版本别名、GPU 可用/不可用两条设备路径、camera 三态里的 true。

失败显性化（DSH_RENDER_ERROR / 非零退出 / fail-closed）在 19b 才加，这里不测。
"""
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


def _receipt(receipt):
    """19b 起 apply_render_config 直接返回回执（打印在队列前导里）。"""
    assert "applied" in receipt
    return receipt["applied"]


def test_engine_alias_switches_name_without_new_failure():
    render = fake_bpy.FakeRender(accepted_engines=("CYCLES", "BLENDER_EEVEE_NEXT"))
    scene = fake_bpy.FakeScene(render=render)
    receipt = CFG.apply_render_config(
        _config(engine="BLENDER_EEVEE", engine_requested=True, samples=32),
        scene,
        fake_bpy.FakeData(),
        "4.2.0 LTS",
        (4, 2, 0),
        fake_bpy.prefs_for(gpu=False),
    )
    assert render.engine == "BLENDER_EEVEE_NEXT"
    applied = _receipt(receipt)
    assert applied["engine_alias"] == "BLENDER_EEVEE_NEXT"
    assert applied["engine_requested_value"] == "BLENDER_EEVEE"
    assert any(w.startswith("engine_alias") for w in applied["warnings"])
    assert scene.eevee.taa_render_samples == 32


def test_gpu_paths_bind_optix_or_fall_back_with_warning():
    prefs = fake_bpy.prefs_for(gpu=True)
    receipt = CFG.apply_render_config(
        _config(engine="CYCLES", engine_requested=True, device="gpu", compute_device_type="OPTIX"),
        fake_bpy.FakeScene(),
        fake_bpy.FakeData(),
        "4.2.0 LTS",
        (4, 2, 0),
        prefs,
    )
    applied = _receipt(receipt)
    assert applied["compute_device_type"] == "OPTIX"
    assert applied["devices_used"] == ["RTX 4060"]
    assert applied["scene_device"] == "GPU"
    assert applied["fell_back_to_cpu"] is False

    receipt = CFG.apply_render_config(
        _config(engine="CYCLES", engine_requested=True, device="gpu"),
        fake_bpy.FakeScene(),
        fake_bpy.FakeData(),
        "4.2.0 LTS",
        (4, 2, 0),
        fake_bpy.prefs_for(gpu=False),
    )
    applied = _receipt(receipt)
    assert applied["fell_back_to_cpu"] is True
    assert applied["scene_device"] == "CPU"
    assert any(w.startswith("gpu_unavailable") for w in applied["warnings"])


def test_camera_true_keeps_scene_camera():
    scene = fake_bpy.FakeScene(camera=fake_bpy.FakeCamera("Keep"))
    receipt = CFG.apply_render_config(
        _config(camera=True),
        scene,
        fake_bpy.FakeData(["Keep"]),
        "4.2.0 LTS",
        (4, 2, 0),
        fake_bpy.prefs_for(gpu=False),
    )
    assert scene.camera.name == "Keep"
    _receipt(receipt)


def test_output_receipt_names_the_actual_file_for_an_explicit_media_name():
    """issue #90：显式 .png 是文件；回执用 frame_path 给出实际落盘文件（帧号插在扩展名前）。"""
    render = fake_bpy.FakeRender()
    receipt = CFG.apply_render_config(
        _config(format="PNG", output="/out/final_cycles.png", frames=[3, 3]),
        fake_bpy.FakeScene(render=render),
        fake_bpy.FakeData(),
        "4.2.0 LTS",
        (4, 2, 0),
        fake_bpy.prefs_for(gpu=False),
    )
    applied = _receipt(receipt)
    assert render.filepath == "/out/final_cycles.png"
    assert applied["output"] == "/out/final_cycles.png"
    assert applied["output_frame"] == 3
    assert applied["output_file"] == "/out/final_cycles0003.png"


def test_output_receipt_uses_the_frame_number_of_a_directory_output():
    receipt = CFG.apply_render_config(
        _config(format="OPEN_EXR", output="/out/seq/", frames=[7, 9]),
        fake_bpy.FakeScene(),
        fake_bpy.FakeData(),
        "4.2.0 LTS",
        (4, 2, 0),
        fake_bpy.prefs_for(gpu=False),
    )
    applied = _receipt(receipt)
    assert applied["output_file"] == "/out/seq/0007.exr"
    assert applied["output_frame"] == 7
