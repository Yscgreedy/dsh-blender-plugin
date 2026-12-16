# -*- coding: utf-8 -*-
"""Native E2E: #15 render passes 真机采集（depth / normal / object_index）。

走真实 Blender 渲染：准备极小的 Cycles 场景（64x64、1 采样），用
passes_impl/capture.py 武装 Compositor File Output，渲染一帧 animation，
再收 manifest —— 钉住：
  · 三个 pass 的 .npy + sidecar 落盘、八项 manifest 齐全、object_index_map 覆盖 Cube；
  · 回执 JSON 不含像素数组（只有路径与元数据），passes-manifest.json 可解析；
  · 未渲染时缺原始产物 → status=skipped、manifest=None（不静默 pass，JS 侧判 degraded）。
"""
from __future__ import annotations

import importlib.util
import json

import bpy
import numpy as np


def _load_capture(ctx):
    path = ctx.repo_root / "runtime" / "py" / "render" / "passes_impl" / "capture.py"
    assert path.is_file(), "capture.py 不在：%s" % path
    spec = importlib.util.spec_from_file_location("dsh_native_render_passes_capture", str(path))
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _build_scene(outdir):
    from mathutils import Vector

    bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, 0.0))
    bpy.ops.object.camera_add(location=(4.0, -4.0, 3.0))
    camera = bpy.context.object
    camera.name = "PassCamera"
    direction = Vector((0.0, 0.0, 0.0)) - camera.location
    camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    bpy.ops.object.light_add(type="SUN", location=(2.0, -2.0, 5.0))
    bpy.context.object.data.energy = 3.0

    scene = bpy.context.scene
    scene.camera = camera
    scene.render.engine = "CYCLES"
    try:
        scene.cycles.device = "CPU"
        scene.cycles.samples = 1
        scene.cycles.use_denoising = False
    except Exception:
        pass
    scene.render.resolution_x = 64
    scene.render.resolution_y = 64
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.filepath = str(outdir / "beauty_")
    scene.frame_start = 1
    scene.frame_end = 1
    scene.frame_set(1)


def test_render_passes_capture_all(ctx):
    capture = _load_capture(ctx)
    outdir = ctx.test_dir / "capture-out"
    outdir.mkdir(parents=True, exist_ok=True)
    _build_scene(outdir)
    spec = {"passes": ["depth", "normal", "object_index"], "outdir": str(outdir), "frames": [1, 1]}
    plan = capture.prepare_passes(spec)
    ctx.require("prepare_passes 成功武装三个 pass", plan.get("ok") is True
                and all((plan.get("capture") or {}).get("armed", {}).values()), plan)
    bpy.ops.render.render(animation=True)
    out = capture.run_passes(spec)
    statuses = {entry.get("name"): entry.get("status") for entry in out.get("passes") or []}
    ctx.require("三个 pass 全部 ok", statuses == {"depth": "ok", "normal": "ok", "object_index": "ok"},
                {"statuses": statuses, "reason": [e.get("reason") for e in out.get("passes") or []]})
    fields = ("path", "frame", "resolution", "dtype", "value_range", "coord_space", "unit", "object_index_map")
    for entry in out["passes"]:
        manifest = entry.get("manifest") or {}
        ctx.require("%s manifest 八项齐全" % entry["name"], tuple(manifest) == fields, manifest)
        ctx.require("%s 产物落盘" % entry["name"], bool(manifest.get("path")) and np.load(manifest["path"]).size > 0,
                    manifest.get("path"))
    depth = out["passes"][0]["manifest"]
    normal = out["passes"][1]["manifest"]
    obj = out["passes"][2]["manifest"]
    ctx.require("depth 口径 camera/meter/float32",
                depth["coord_space"] == "camera" and depth["unit"] == "meter" and depth["dtype"] == "float32", depth)
    ctx.require("normal 口径 world/normalized/float32 且三层",
                normal["coord_space"] == "world" and normal["dtype"] == "float32"
                and np.load(normal["path"]).ndim == 3, normal)
    ctx.require("object_index uint32 且映射覆盖 Cube",
                obj["dtype"] == "uint32" and "Cube" in (obj.get("object_index_map") or {}).values(), obj)
    mapping = out.get("object_index_map") or {}
    ctx.require("整场景 object_index_map 含 Cube", "Cube" in mapping.values(), mapping)
    summary = outdir / "passes" / "passes-manifest.json"
    ctx.require("passes-manifest.json 可解析", summary.is_file(), str(summary))
    parsed = json.loads(summary.read_text(encoding="utf-8"))
    ctx.require("manifest 汇总带三个 pass", len(parsed.get("passes") or []) == 3, parsed.get("passes"))
    text = json.dumps(out)
    ctx.require("回执不含像素数组（<8KB）", "ndarray" not in text and len(text) < 8000, len(text))


def test_render_passes_missing_raw_degrades(ctx):
    capture = _load_capture(ctx)
    outdir = ctx.test_dir / "no-render"
    outdir.mkdir(parents=True, exist_ok=True)
    _build_scene(outdir)
    spec = {"passes": ["depth", "object_index"], "outdir": str(outdir), "frames": [1, 1]}
    plan = capture.prepare_passes(spec)
    ctx.require("prepare 仍成功写计划", plan.get("ok") is True, plan)
    out = capture.run_passes(spec)
    entries = out.get("passes") or []
    statuses = {entry.get("name"): entry.get("status") for entry in entries}
    ctx.require("未渲染 → 每个 pass 都 skipped 且无 manifest",
                statuses == {"depth": "skipped", "object_index": "skipped"}
                and all(entry.get("manifest") is None for entry in entries), {"statuses": statuses, "entries": entries})


def _check_depth_in_meters(ctx, scale):
    capture = _load_capture(ctx)
    outdir = ctx.test_dir / "depth"
    outdir.mkdir(parents=True)
    bpy.ops.mesh.primitive_plane_add(size=2.0)
    bpy.ops.object.camera_add(location=(0.0, 0.0, 5.0), rotation=(0.0, 0.0, 0.0))
    camera = bpy.context.object
    camera.data.type = "ORTHO"
    camera.data.ortho_scale = 4.0  # Foreground in the center, uncovered background in each corner.
    camera.data.clip_end = 23.0
    scene = bpy.context.scene
    scene.camera = camera
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = scale
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 1
    scene.cycles.use_denoising = False
    scene.render.resolution_x = 32
    scene.render.resolution_y = 32
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.filepath = str(outdir / "beauty_")
    scene.frame_start = 1
    scene.frame_end = 1
    scene.frame_set(1)
    payload = {"passes": ["depth"], "outdir": str(outdir), "frame": 1}
    plan = capture.prepare_passes(payload)
    ctx.require("depth pass armed", plan.get("ok") is True and plan["capture"]["armed"]["depth"], plan)
    expected = 5.0 * scene.unit_settings.scale_length
    bpy.ops.render.render(animation=True)
    # Collection must use the rendered scene's recorded scale even if the live context was changed.
    scene.unit_settings.scale_length = 2.0
    result = capture.run_passes(payload)
    entry = result["passes"][0]
    ctx.require("depth pass collected successfully", entry["status"] == "ok", entry)
    metadata = entry["manifest"]
    depth = np.load(metadata["path"])
    ctx.require("depth NPY uses float32 meters",
                metadata["unit"] == "meter" and depth.dtype == np.float32 and depth.shape == (32, 32), metadata)
    ctx.require("center is physical depth", bool(np.isclose(depth[16, 16], expected, rtol=1e-6, atol=0.0)),
                {"expected": expected, "found": float(depth[16, 16])})
    ctx.require("background marker stays 1e10", float(depth[0, 0]) == 1e10, float(depth[0, 0]))
    low, high = metadata["value_range"]
    ctx.require("value_range tracks converted data and retains the background marker",
                bool(np.isclose(low, expected, rtol=1e-6, atol=0.0)) and high == 1e10, metadata)


def test_render_depth_default_meter_scale(ctx):
    _check_depth_in_meters(ctx, 1.0)


def test_render_depth_millimeter_scale(ctx):
    _check_depth_in_meters(ctx, 0.001)
