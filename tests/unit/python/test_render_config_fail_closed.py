# -*- coding: utf-8 -*-
"""issue #19（失败显性化阶段）：apply_render_config 的 fail-closed 语义（伪 bpy）。

断言的是结构化回执与「字段级失败不吞其它字段」：
  - 任一字段失败 → ok=False + code=render_config_apply_failed + field；
  - samples 在无采样引擎上不再只 warning；camera=true 无相机 / 相机名不存在都算失败；
  - 设备绑不上仍是 degraded（ok=True + fell_back_to_cpu），不算失败；
  - compute_device_type=NONE 四层同口径里，Python 侧接受并按 CPU 落地。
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


def _apply(config, scene=None, data=None, prefs=None, version_string="4.2.0 LTS", version=(4, 2, 0)):
    return CFG.apply_render_config(
        config,
        scene or fake_bpy.FakeScene(),
        data if data is not None else fake_bpy.FakeData(),
        version_string,
        version,
        prefs if prefs is not None else fake_bpy.prefs_for(gpu=False),
    )


def test_valid_config_applies_and_reports_ok():
    render = fake_bpy.FakeRender()
    scene = fake_bpy.FakeScene(render=render)
    receipt = _apply(
        _config(
            engine="CYCLES",
            engine_requested=True,
            resolution=[16, 9],
            samples=64,
            device="cpu",
            compute_device_type="NONE",
            format="OPEN_EXR",
            output="/tmp/out/",
            camera="Cam",
        ),
        scene=scene,
        data=fake_bpy.FakeData(["Cam"]),
    )
    assert receipt["ok"] is True, receipt
    assert receipt["code"] is None
    assert receipt["failures"] == []
    assert render.image_settings.file_format == "OPEN_EXR"
    assert render.filepath == "/tmp/out/"
    assert scene.camera.name == "Cam"
    assert receipt["applied"]["compute_device_type"] == "NONE"
    assert receipt["applied"]["scene_device"] == "CPU"


def test_structural_invalid_does_not_touch_scene():
    scene = fake_bpy.FakeScene()
    receipt = _apply(_config(samples="sixty", device="sometimes"), scene=scene)
    assert receipt["ok"] is False
    assert receipt["code"] == "render_config_apply_failed"
    assert [f["field"] for f in receipt["failures"]] == ["samples", "device"]
    # 结构非法时一条参数都不落地。
    assert scene.render.filepath == "/tmp/blender-default/"
    assert scene.cycles.samples == 4096


def test_engine_failure_keeps_other_fields_and_reports_version():
    render = fake_bpy.FakeRender(accepted_engines=("CYCLES",))
    receipt = _apply(
        _config(engine="BLENDER_EEVEE_NEXT", engine_requested=True, resolution=[8, 8], format="PNG"),
        scene=fake_bpy.FakeScene(render=render),
        version_string="5.3.0",
        version=(5, 3, 0),
    )
    assert receipt["ok"] is False
    assert receipt["code"] == "render_config_apply_failed"
    assert receipt["field"] == "engine"
    assert "5.3.0" in receipt["failures"][0]["message"]
    assert "BLENDER_EEVEE" in receipt["failures"][0]["message"]
    assert render.image_settings.file_format == "PNG"


def test_resolution_failure_does_not_stop_later_fields():
    render = fake_bpy.FakeRender(fail_resolution=True)
    receipt = _apply(
        _config(resolution=[640, 480], format="JPEG", output="/tmp/y/"),
        scene=fake_bpy.FakeScene(render=render),
    )
    assert receipt["ok"] is False
    assert receipt["field"] == "resolution"
    assert render.image_settings.file_format == "JPEG"
    assert render.filepath == "/tmp/y/"


def test_samples_on_engine_without_samples_is_a_failure():
    render = fake_bpy.FakeRender(accepted_engines=("BLENDER_WORKBENCH",))
    receipt = _apply(
        _config(engine="BLENDER_WORKBENCH", engine_requested=True, samples=8),
        scene=fake_bpy.FakeScene(render=render),
    )
    assert receipt["ok"] is False
    assert receipt["field"] == "samples"
    assert "不支持采样数" in receipt["failures"][0]["message"]


def test_camera_true_without_scene_camera_is_a_failure():
    receipt = _apply(_config(camera=True), scene=fake_bpy.FakeScene(camera=None))
    assert receipt["ok"] is False
    assert receipt["field"] == "camera"


def test_missing_camera_name_is_a_failure():
    receipt = _apply(_config(camera="Missing"), data=fake_bpy.FakeData(["Cam"]))
    assert receipt["ok"] is False
    assert receipt["field"] == "camera"
    assert "Missing" in receipt["failures"][0]["message"]


def test_gpu_unavailable_is_degraded_not_failed():
    receipt = _apply(
        _config(device="gpu"),
        prefs=fake_bpy.prefs_for(gpu=False),
    )
    assert receipt["ok"] is True
    assert receipt["applied"]["fell_back_to_cpu"] is True
    assert any(w.startswith("gpu_unavailable") for w in receipt["applied"]["warnings"])


def test_compute_device_type_none_binds_cpu():
    prefs = fake_bpy.prefs_for(gpu=True)
    receipt = _apply(_config(device="auto", compute_device_type="NONE"), prefs=prefs)
    assert receipt["ok"] is True
    assert receipt["applied"]["scene_device"] == "CPU"
    assert receipt["applied"]["compute_device_type"] == "NONE"


def test_malformed_frames_is_structural_invalid():
    """issue #90：frames 参与 output_file 计算，非法结构必须在落地前 fail-closed。"""
    scene = fake_bpy.FakeScene()
    receipt = _apply(_config(frames=[1]), scene=scene)
    assert receipt["ok"] is False
    assert receipt["code"] == "render_config_apply_failed"
    assert [f["field"] for f in receipt["failures"]] == ["frames"]
    # 结构非法时一条参数都不落地。
    assert scene.render.filepath == "/tmp/blender-default/"
