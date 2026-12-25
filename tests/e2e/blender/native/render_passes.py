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
from pathlib import Path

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


def _load_attribution(ctx):
    path = ctx.repo_root / "tools" / "object_index_roi.py"
    spec = importlib.util.spec_from_file_location("dsh_native_object_index_roi", path)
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
        ctx.require("%s manifest 八项齐全" % entry["name"], tuple(manifest)[:8] == fields, manifest)
        ctx.require("%s raster provenance explicit" % entry["name"], "raster" in manifest, manifest)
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


def _arm_rerun(ctx, spec, outdir, scale=1.0):
    # Like separate queue jobs, start from a reopened scene with no DSH-created nodes.
    bpy.ops.wm.read_factory_settings(use_empty=True)
    _build_scene(outdir)
    scene = bpy.context.scene
    scene.unit_settings.scale_length = scale
    if "frames" in spec:
        scene.frame_start, scene.frame_end = spec["frames"]
    capture = _load_capture(ctx)
    plan = capture.prepare_passes(spec)
    ctx.require("real compositor requested outputs armed",
                plan.get("ok") is True and all(plan["capture"]["armed"].values()), plan)
    return capture


def _check_pass_receipt(ctx, result, expected):
    entries = {entry["name"]: entry for entry in result["passes"]}
    statuses = {name: entry["status"] for name, entry in entries.items()}
    ctx.require("receipt describes only this capture", statuses == expected, entries)
    ctx.require("missing pass has no attachment", all(
        entry["manifest"] is None and entry["reason"] for entry in entries.values() if entry["status"] != "ok"
    ), entries)
    with open(result["summary"], encoding="utf-8") as fh:
        actual = json.load(fh)
    ctx.require("persisted summary matches receipt", actual["passes"] == result["passes"], actual)
    latest = Path(result["outdir"]).parent / "passes-manifest.json"
    if Path(result["summary"]) != latest:
        ctx.require("latest summary is only a copy of the current capture summary",
                    latest.read_bytes() == Path(result["summary"]).read_bytes(), latest)
    return entries


def _run_rerun(ctx, spec, outdir, scale=1.0, skip_normal=False):
    _arm_rerun(ctx, spec, outdir, scale)
    if skip_normal:
        scene = bpy.context.scene
        five_x = bpy.app.version[0] >= 5
        tree = scene.compositing_node_group if five_x else scene.node_tree
        nodes = [n for n in tree.nodes if n.bl_idname == "CompositorNodeOutputFile"
                 and (n.file_name if five_x else n.file_slots[0].path).startswith("normal_")]
        ctx.require("remove only the armed normal output before real render", len(nodes) == 1, len(nodes))
        tree.nodes.remove(nodes[0])
    bpy.ops.render.render(animation=True)
    # The actual queue executes the pre/post snippets in separate module namespaces.
    return _load_capture(ctx).run_passes(spec)


def test_render_passes_reused_directory_missing_and_then_successful(ctx):
    outdir = ctx.test_dir / "shared"
    outdir.mkdir()
    spec = {"passes": ["depth"], "outdir": str(outdir), "frame": 1}
    first = _run_rerun(ctx, spec, outdir)
    depth = _check_pass_receipt(ctx, first, {"depth": "ok"})["depth"]["manifest"]
    original = Path(depth["path"]).read_bytes()
    note = outdir / "passes" / "user-note.txt"
    note.write_text("keep me", encoding="utf-8")

    _arm_rerun(ctx, spec, outdir)
    missing = _load_capture(ctx).run_passes(spec)
    _check_pass_receipt(ctx, missing, {"depth": "skipped"})
    ctx.require("prior pixels and user files remain intact after a missing frame",
                Path(depth["path"]).read_bytes() == original and note.read_text(encoding="utf-8") == "keep me")

    second = _run_rerun(ctx, spec, outdir, scale=0.01)
    rerun = _check_pass_receipt(ctx, second, {"depth": "ok"})["depth"]["manifest"]
    ctx.require("successful same-dir rerun has fresh pixels without rewriting history",
                rerun["path"] != depth["path"] and Path(depth["path"]).read_bytes() == original
                and np.isclose(rerun["value_range"][0], depth["value_range"][0] * 0.01, rtol=1e-5),
                {"first": depth, "current": rerun})
    ctx.require("history summaries remain available", first["summary"] != second["summary"]
                and json.loads(Path(first["summary"]).read_text(encoding="utf-8"))["passes"] == first["passes"])


def test_render_passes_reused_directory_true_partial(ctx):
    outdir = ctx.test_dir / "shared"
    outdir.mkdir()
    spec = {"passes": ["depth", "normal"], "outdir": str(outdir), "frame": 1}
    first = _run_rerun(ctx, spec, outdir)
    previous = _check_pass_receipt(ctx, first, {"depth": "ok", "normal": "ok"})
    old_normal = Path(previous["normal"]["manifest"]["path"])
    original = old_normal.read_bytes()
    rerun = _run_rerun(ctx, spec, outdir, scale=0.01, skip_normal=True)
    current = _check_pass_receipt(ctx, rerun, {"depth": "ok", "normal": "skipped"})
    ctx.require("rendition really wrote fresh depth but left prior normal intact",
                np.isclose(current["depth"]["manifest"]["value_range"][0],
                           previous["depth"]["manifest"]["value_range"][0] * 0.01, rtol=1e-5)
                and old_normal.read_bytes() == original)


def test_render_passes_ignored_abandoned_raw(ctx):
    outdir = ctx.test_dir / "shared"
    outdir.mkdir()
    spec = {"passes": ["depth"], "outdir": str(outdir), "frame": 1}
    _arm_rerun(ctx, spec, outdir)
    bpy.ops.render.render(animation=True)
    # Simulate a previous job that ended between rendering and finalization.
    abandoned = next((outdir / "passes").rglob("depth*.exr"))
    original = abandoned.read_bytes()
    _arm_rerun(ctx, spec, outdir)
    _check_pass_receipt(ctx, _load_capture(ctx).run_passes(spec), {"depth": "skipped"})
    ctx.require("the abandoned capture's EXR was not consumed or removed",
                abandoned.read_bytes() == original)


def test_render_passes_reused_directory_missing_later_frame(ctx):
    outdir = ctx.test_dir / "shared"
    outdir.mkdir()
    spec = {"passes": ["depth"], "outdir": str(outdir), "frames": [1, 2]}
    first = _run_rerun(ctx, spec, outdir)
    _check_pass_receipt(ctx, first, {"depth": "ok"})
    first_dir = Path(first["summary"]).parent
    first_frame = first_dir / "depth_0001.npy"
    second_frame = first_dir / "depth_0002.npy"
    ctx.require("two original frames emitted", first_frame.is_file() and second_frame.is_file())
    earlier = second_frame.read_bytes()

    _arm_rerun(ctx, spec, outdir)
    # The prelude still promised frames 1 and 2, but Blender actually writes only frame 1.
    bpy.context.scene.frame_end = 1
    bpy.ops.render.render(animation=True)
    partial = _load_capture(ctx).run_passes(spec)
    row = _check_pass_receipt(ctx, partial, {"depth": "skipped"})["depth"]
    current_dir = Path(partial["summary"]).parent
    ctx.require("the missing later frame is identified and cannot borrow previous pixels",
                "frame=2" in row["reason"] and (current_dir / "depth_0001.npy").is_file()
                and not (current_dir / "depth_0002.npy").exists() and second_frame.read_bytes() == earlier, row)


def test_object_index_excludes_disabled_collection_paths(ctx):
    capture = _load_capture(ctx)
    outdir = ctx.test_dir / "collections"
    outdir.mkdir()
    _build_scene(outdir)
    scene = bpy.context.scene
    layer = bpy.context.view_layer
    scene.camera.location = (0, 0, 6)
    scene.camera.rotation_euler = (0, 0, 0)
    scene.camera.data.type = "ORTHO"
    scene.camera.data.ortho_scale = 5

    def collection(name, parent):
        group = bpy.data.collections.new(name)
        parent.children.link(group)
        return group

    visible = collection("Visible", scene.collection)
    hidden = collection("HiddenInRender", scene.collection)
    nested = collection("NestedUnderHidden", hidden)
    excluded = collection("ExcludedInViewLayer", scene.collection)
    shared = collection("SharedUnderTwoParents", hidden)
    visible.children.link(shared)
    hidden.hide_render = True
    layer.layer_collection.children[excluded.name].exclude = True

    def plane(name, position, *collections):
        bpy.ops.mesh.primitive_plane_add(size=0.75, location=position)
        obj = bpy.context.object
        obj.name = name
        for group in list(obj.users_collection):
            group.objects.unlink(obj)
        for group in collections:
            group.objects.link(obj)
        return obj

    plane("MultiLinked", (1.25, 0, 0), visible, nested)
    plane("SharedCollection", (0, 1.25, 0), shared)
    plane("RenderHiddenCollection", (-1.25, 0, 1), nested)
    plane("RenderExcludedLayer", (-1.25, 0, 0), excluded)
    plane("ObjectHiddenInRender", (-1.25, 0, 0), visible).hide_render = True
    plane("ViewportOnlyHidden", (-1.25, 0, 0), visible).hide_viewport = True
    plane("EligibleButNoPixels", (0, 0, -1), visible)
    spec = {"passes": ["object_index"], "outdir": str(outdir), "frame": 1}
    plan = capture.prepare_passes(spec)
    ctx.require("index capture armed", plan.get("ok") is True and plan["capture"]["armed"]["object_index"], plan)
    bpy.ops.render.render(animation=True)
    result = capture.run_passes(spec)
    entry = result["passes"][0]
    ctx.require("actual object index frame captured", entry["status"] == "ok", entry)
    mapping = result["object_index_map"]
    pixels = np.load(entry["manifest"]["path"])
    counts = {name: int((pixels == int(index)).sum()) for index, name in mapping.items()}
    ctx.check("indices describe only render-eligible collection paths",
              set(counts) == {"Cube", "MultiLinked", "SharedCollection", "EligibleButNoPixels", "ViewportOnlyHidden"},
              counts)
    ctx.check("objects and collections with a visible link remain eligible",
              counts.get("MultiLinked", 0) > 0 and counts.get("SharedCollection", 0) > 0, counts)
    ctx.check("render membership ignores viewport-only hiding", counts.get("ViewportOnlyHidden", 0) > 0, counts)
    ctx.check("no sampled pixels does not remove a render-eligible object", counts.get("EligibleButNoPixels") == 0, counts)


def test_object_index_raster_coordinates(ctx):
    capture = _load_capture(ctx)
    _build_scene(ctx.test_dir)
    scene = bpy.context.scene
    render = scene.render
    scene.camera.location = (0, 0, 6)
    scene.camera.rotation_euler = (0, 0, 0)
    scene.camera.data.type = "ORTHO"
    scene.camera.data.ortho_scale = 8
    render.threads_mode = "FIXED"
    render.threads = 2
    render.resolution_x = 83
    render.resolution_y = 63
    render.resolution_percentage = 61  # [50, 38], not rounded to [51, 38].
    cube = bpy.data.objects["Cube"]
    cube.location = (1.15, 0.6, 0)
    cube.scale = (1.8, 0.85, 0.15)
    bpy.ops.mesh.primitive_cube_add(size=.5, location=(-1.7, 1.8, 0))
    bpy.context.object.name = "OutsideCrop"
    # 0.58f × 50 is 29 in Blender's float32 product, 28 with a binary64 product.
    render.border_min_x = .58
    render.border_max_x = .86
    render.border_min_y = .29
    render.border_max_y = .79

    def render_index(label, border, crop):
        outdir = ctx.test_dir / label
        outdir.mkdir()
        render.filepath = str(outdir / "frame_")
        render.use_border = border
        render.use_crop_to_border = crop
        spec = {"passes": ["object_index"], "outdir": str(outdir), "frames": [1, 1]}
        capture.prepare_passes(spec)
        bpy.ops.render.render(animation=True)
        receipt = capture.run_passes(spec)
        row = receipt["passes"][0]
        ctx.require("object_index captured: " + label, row["status"] == "ok", row)
        saved = row["manifest"]
        disk = capture._manifest().load_manifest(Path(saved["path"]).with_suffix(".json"))
        ctx.require("sidecar and receipt agree: " + label, disk == saved, disk)
        return saved, np.load(saved["path"], allow_pickle=False)

    def assert_raster(label, manifest, resolution, origin, full=(50, 38)):
        ctx.require(label + " resolution unchanged", manifest["resolution"] == resolution, manifest)
        expected = {"full_resolution": list(full), "origin": origin} if verified_version else None
        ctx.require(label + " verified full-frame binding", manifest.get("raster") == expected, manifest)

    verified_version = tuple(bpy.app.version) in ((4, 2, 10), (5, 3, 0))
    source_manifest, source = render_index("full", False, False)
    assert_raster("full", source_manifest, [50, 38], [0, 0])
    full_border_manifest, full_border = render_index("border_uncropped", True, False)
    assert_raster("border without crop", full_border_manifest, [50, 38], [0, 0])
    crop_manifest, cropped = render_index("crop", True, True)
    assert_raster("crop", crop_manifest, [14, 19], [29, 8])
    expected_pixels = source[8:27, 29:43]
    ctx.require("native crop is the exact asymmetric full-frame slice",
                np.array_equal(cropped, expected_pixels) and np.any(expected_pixels)
                and not np.array_equal(cropped, source[:19, :14]), crop_manifest)
    ctx.require("uncropped border keeps the same coordinates, with background outside the border",
                np.array_equal(full_border[8:27, 29:43], expected_pixels)
                and np.count_nonzero(full_border) == np.count_nonzero(expected_pixels), full_border_manifest)

    attribution = _load_attribution(ctx)
    crop_sidecar = Path(crop_manifest["path"]).with_suffix(".json")
    report = attribution.analyze(crop_sidecar)
    subject = next(item for item in report["objects"] if item["name"] == "Cube")
    ys, xs = np.nonzero(cropped == subject["id"])
    box = [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]
    ctx.require("real sampled object attribution matches independent NumPy counts and box",
                report["verdict"] == "pass" and subject["count"] == len(xs) and subject["bbox_local"] == box
                and report["pixels"]["unassigned"] == int(np.count_nonzero(cropped == 0)), report)
    if verified_version:
        full_report = attribution.analyze(crop_sidecar, [29, 8, 43, 27], "full")
        ctx.require("real crop-local pixels and full-frame coordinates identify the same object",
                    full_report == report and report["roi_full"] == [29, 8, 43, 27]
                    and subject["bbox_full"] == [box[0] + 29, box[1] + 8, box[2] + 29, box[3] + 8], report)
    else:
        ctx.require("unverified Blender version keeps actual ROI crop-local", report["roi_full"] is None, report)

    render.border_min_x, render.border_max_x = .18, .46
    shifted_manifest, shifted = render_index("shifted", True, True)
    render.border_min_x, render.border_max_x = .58, .86
    ctx.require("same-sized independent Blender crop differs", shifted.shape == cropped.shape
                and shifted_manifest["array_sha256"] != crop_manifest["array_sha256"], shifted_manifest)
    wrong_dir = ctx.test_dir / "swapped"
    wrong_dir.mkdir()
    wrong_sidecar = wrong_dir / crop_sidecar.name
    wrong_sidecar.write_bytes(crop_sidecar.read_bytes())
    wrong_sidecar.with_suffix(".npy").write_bytes(Path(shifted_manifest["path"]).read_bytes())
    mismatch = None
    try:
        attribution.analyze(wrong_sidecar)
    except ValueError as exc:
        mismatch = str(exc)
    ctx.require("wrong same-sized native pixels never produce an attribution", mismatch == "array_sha256_mismatch",
                mismatch)

    for callback_name in ("render_pre", "render_stats"):
        calls = 0

        def on_render(_payload):
            nonlocal calls
            calls += 1

        callbacks = getattr(bpy.app.handlers, callback_name)
        callbacks.append(on_render)
        try:
            unknown, pixels = render_index("unknown_" + callback_name, True, True)
        finally:
            callbacks.remove(on_render)
        ctx.require("stock rendering invoked " + callback_name, calls > 0, calls)
        ctx.require(callback_name + " gets unknown origin without changing pixels or legacy receipt",
                    "raster" in unknown and unknown["raster"] is None
                    and unknown["resolution"] == [14, 19] and np.array_equal(cropped, pixels), unknown)

    render.resolution_x = 85
    render.resolution_y = 65  # At 61%: odd raster [51, 39].
    render.border_min_x, render.border_max_x = .25, 1
    render.border_min_y, render.border_max_y = .375, 1
    odd_manifest, odd_full = render_index("odd_full", False, False)
    assert_raster("odd full", odd_manifest, [51, 39], [0, 0], full=(51, 39))
    edge_manifest, edge = render_index("top_right_edge", True, True)
    assert_raster("top/right edge", edge_manifest, [39, 25], [12, 0], full=(51, 39))
    ctx.require("top/right edge exactly reaches the odd full-raster boundary",
                np.array_equal(edge, odd_full[:25, 12:51]) and np.any(edge), edge_manifest)
