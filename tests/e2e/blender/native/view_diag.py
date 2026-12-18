# -*- coding: utf-8 -*-
"""Native E2E: view diagnostics core without capture (T11b.2).

Ported from the archived view_diag_selftest.py up to the OpenGL capture boundary.
The archived wrapper was GUI-only because bpy.ops.render.opengl needs an OpenGL
context; this headless module keeps the projection/coverage/empty-frame
diagnostics, while capture itself moves to gui/native/view_capture.py (T11b.7).
"""

from __future__ import annotations

import json

import bmesh
import bpy


def test_view_diagnostics_core(ctx):
    api = ctx.api("view")
    pre = set(bpy.data.objects.keys())

    me = bpy.data.meshes.new("DSH_VIEW_SELFTEST")
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=2.0)
    bm.to_mesh(me)
    bm.free()
    ob = bpy.data.objects.new("DSH_VIEW_SELFTEST", me)
    bpy.context.scene.collection.objects.link(ob)
    bpy.context.view_layer.update()

    try:
        ctx.check("VIEW_VERSION >= 4（v0.9.4+：诊断惰性化与自动取景）", int(api.get("version") or 0) >= 4, api.get("version"))
        for k in ("gui_frame", "gui_shading", "gui_open", "gui_help"):
            ctx.check("GUI 原语已注册：%s" % k, callable(api.get(k)))

        diag = api["diagnostics"]
        _scene_bbox = diag["scene_bbox"]
        _coverage = diag["coverage"]
        _objects_in_frame = diag["objects_in_frame"]
        _empty_frame_note = diag["empty_frame_note"]
        bb = _scene_bbox()
        ctx.check("_scene_bbox 能算（center/span；场景可能还有默认方块，只断言 span ≥ 2）",
                  bb and abs(bb["span"] - 2.0) < 1e-6 and bb["objects"] >= 1
                  and bb["min"] == [-1.0, -1.0, -1.0], bb)

        spec_ok = {"from": [2.5, 2.5, 2.5], "look_at": [0, 0, 0], "width": 160, "height": 90,
                   "lens": 50.0, "sensor": 36.0, "clip_start": 0.1, "clip_end": 1000.0,
                   "sensor_fit": "AUTO", "ortho": False, "ortho_scale": 10.0, "shift_x": 0.0, "shift_y": 0.0}
        names_ok, margin_ok = _objects_in_frame(spec_ok)
        ctx.check("投影入框：正对着时能数到被测对象",
                  "DSH_VIEW_SELFTEST" in names_ok and margin_ok is not None,
                  {"names": names_ok, "margin_px": margin_ok})
        names_far, margin_far = _objects_in_frame(dict(spec_ok, **{"from": [8, 8, 8]}))
        ctx.check("投影入框：退远后完全在画内（margin_px > 0）",
                  margin_far is not None and margin_far > 0, {"names": names_far, "margin_px": margin_far})

        spec_bad = dict(spec_ok, **{"from": [10, 10, 10], "look_at": [20, 20, 20]})
        names_bad, _ = _objects_in_frame(spec_bad)
        ctx.check("投影入框：背离场景时数不到被测对象（这就是「瞄空」的判据）",
                  "DSH_VIEW_SELFTEST" not in names_bad, names_bad)
        warn = _empty_frame_note(0.0, bb, spec_bad, names_bad)
        ctx.check("空帧告警：code=frame_looks_empty + 带 scene_bbox + 带 suggest",
                  warn and warn.get("code") == "frame_looks_empty" and warn.get("scene_bbox")
                  and (warn.get("suggest") or {}).get("look_at") == [0.0, 0.0, 0.0], warn)
        ctx.check("空帧告警：非空画面时不误报", _empty_frame_note(0.5, bb, spec_ok, names_ok) is None)

        W, H = 64, 36
        flat = bytearray([40, 40, 40, 255] * (W * H))
        ctx.check("_coverage：整幅同色 ≈ 0", _coverage(bytes(flat), W, H, None) < 1e-6)
        patched = bytearray(flat)
        for y in range(0, 8):
            for x in range(0, 8):
                i = (y * W + x) * 4
                patched[i:i + 3] = b"\xff\xff\xff"
        cov = _coverage(bytes(patched), W, H, None)
        ctx.check("_coverage：局部白块被算进去（≈64/2304）", 0.01 < cov < 0.06, cov)

        sug = (warn or {}).get("suggest") or {}
        if sug:
            spec_sug = dict(spec_ok, **{"from": sug["from"], "look_at": sug["look_at"]})
            names_sug, _ = _objects_in_frame(spec_sug)
            ctx.check("suggest 的 from/look_at 真能看到对象（照它再出一次即可）",
                      "DSH_VIEW_SELFTEST" in names_sug, names_sug)

        thr = diag.get("empty_png_bytes")
        ctx.check("阈值已暴露给自检（empty_png_bytes）", isinstance(thr, int) and thr > 0, thr)

        h = ctx.parse(api["help"]())
        ctx.check("help 里写明诊断的触发条件（默认不跑/近空补跑/可强制）",
                  "diagnostics_v3" in h
                  and "默认不跑" in json.dumps(h.get("diagnostics_v3") or {}, ensure_ascii=False),
                  list(h.keys())[:8])
    finally:
        try:
            bpy.data.objects.remove(ob, do_unlink=True)
            bpy.data.meshes.remove(me, do_unlink=True)
        except Exception:
            pass

    left = set(bpy.data.objects.keys()) - pre
    ctx.check("自检不留下对象", left == set(), sorted(left))


def test_perspective_fit_frames_each_corner(ctx):
    from unittest.mock import patch

    from bpy_extras.object_utils import world_to_camera_view
    from mathutils import Matrix, Vector

    from runtime.py.render import view

    bpy.ops.mesh.primitive_cube_add()
    box = bpy.context.object
    box.location = (2.0, -3.0, 4.0)
    cam_data = bpy.data.cameras.new("Frame verification")
    cam = bpy.data.objects.new("Frame verification", cam_data)
    scene = bpy.context.scene
    scene.collection.objects.link(cam)
    render = scene.render

    # Exercise the public capture API with real Blender geometry and matrices.
    # Only the final GPU draw is replaced so this test also runs in background.
    def offscreen(spec, *_args):
        return bytes(spec["width"] * spec["height"] * 4), {}

    cases = (
        ("landscape", (400, 100), (1.0, 0.1, 1.0), (2.0, -13.0, 4.0), 1.15),
        ("portrait", (100, 400), (1.0, 0.1, 1.0), (2.0, -13.0, 4.0), 1.15),
        ("deep", (160, 160), (1.0, 9.0, 1.0), (2.0, -13.0, 4.0), 1.3),
        ("oblique", (240, 150), (2.0, 3.0, 1.0), (4.0, -13.0, 9.0), 1.15),
        ("near", (160, 160), (0.01, 0.01, 0.01), (2.0, -13.0, 4.0), 1.15),
    )
    capture = ctx.api("view")["capture"]
    with patch.object(view, "_capture_viewport", side_effect=offscreen):
        for name, (width, height), scale, camera_from, margin in cases:
            clip_start = 0.1
            box.scale = scale
            bpy.context.view_layer.update()
            path = str(ctx.test_dir / (name + ".png"))
            result = ctx.parse(capture({
                "fit": box.name, "from": camera_from, "ortho": False,
                "width": width, "height": height, "clip_start": clip_start,
                "fit_margin": margin, "path": path,
            }, probe={"ok": True}))
            if not ctx.check(name + ": public capture used perspective fit",
                             result.get("verdict") == "pass" and result.get("fit", {}).get("ortho") is False,
                             result):
                continue

            spec = result["spec"]
            center = Vector(box.location)
            start = (Vector(camera_from) - center).normalized()
            fitted = (Vector(spec["from"]) - center).normalized()
            ctx.check(name + ": keeps the target center and viewing direction",
                      (Vector(spec["look_at"]) - center).length < 1e-6 and (start - fitted).length < 1e-5,
                      spec)
            vm = Matrix(result["matrix"]["view"])
            pm = Matrix(result["matrix"]["proj"])
            cam.location = spec["from"]
            cam.rotation_euler = (Vector(spec["look_at"]) - cam.location).to_track_quat("-Z", "Y").to_euler()
            cam_data.lens = spec["lens"]
            cam_data.sensor_width = spec["sensor"]
            cam_data.clip_start = clip_start
            render.resolution_x, render.resolution_y = width, height
            bpy.context.view_layer.update()

            world = [box.matrix_world @ Vector(corner) for corner in box.bound_box]
            native = [world_to_camera_view(scene, cam, point) for point in world]
            clip = [pm @ vm @ point.to_4d() for point in world]
            ctx.check(name + ": all corners satisfy Blender's padding and near plane",
                      all(abs(2 * p.x - 1) <= 1 / margin + 1e-4
                          and abs(2 * p.y - 1) <= 1 / margin + 1e-4 and p.z >= clip_start - 1e-6
                          for p in native),
                      [tuple(p) for p in native])
            if name != "near":
                edge = max(max(abs(2 * p.x - 1), abs(2 * p.y - 1)) for p in native)
                ctx.check(name + ": fits tightly without excessive zoom-out", abs(edge - 1 / margin) < 1e-4, edge)
            ctx.check(name + ": viewport receipt agrees with Blender's camera",
                      all(c.w > 0 and abs(c.x / c.w - (2 * p.x - 1)) < 1e-4
                          and abs(c.y / c.w - (2 * p.y - 1)) < 1e-4
                          for p, c in zip(native, clip)),
                      [tuple(p) for p in clip])

        box.scale = (1.0, 0.1, 1.0)
        bpy.context.view_layer.update()
        path = str(ctx.test_dir / "controls.png")
        opts = {"from": [2.0, -13.0, 4.0], "look_at": [2.0, -3.0, 4.0], "width": 400, "height": 100, "path": path}
        ortho = ctx.parse(capture(dict(opts, fit=box.name), probe={"ok": True}))
        ctx.check("omitting ortho still uses the original orthographic fit",
                  ortho.get("fit", {}).get("ortho_scale") == 9.2 and ortho["spec"]["ortho"] is True
                  and ortho["fit"]["distance"] == 4.3, ortho)
        explicit = ctx.parse(capture(dict(opts, ortho=False), probe={"ok": True}))
        ctx.check("without fit, explicit perspective coordinates are unchanged",
                  "fit" not in explicit and explicit["spec"]["from"] == opts["from"]
                  and explicit["spec"]["look_at"] == opts["look_at"] and explicit["spec"]["ortho"] is False, explicit)


def test_frame_diagnostics_respect_camera_depth_without_discarding_straddlers(ctx):
    from bpy_extras.object_utils import world_to_camera_view
    from mathutils import Vector

    diag = ctx.api("view")["diagnostics"]
    scene = bpy.context.scene
    data = bpy.data.cameras.new("DepthDiagnostic")
    camera = bpy.data.objects.new("DepthDiagnostic", data)
    scene.collection.objects.link(camera)
    data.clip_start, data.clip_end = 0.5, 6.0
    data.ortho_scale, data.lens = 6.0, 50.0
    scene.render.resolution_x = scene.render.resolution_y = 128

    def box(name, position, scale=(0.1, 0.1, 0.1)):
        bpy.ops.mesh.primitive_cube_add(size=1, location=position)
        obj = bpy.context.object
        obj.name = name
        obj.scale = scale
        return obj

    front = box("DepthInFrame", (0.4, 0, -3))
    across = box("DepthStraddlesBothPlanes", (0, 0, -4), (0.12, 0.12, 8.2))
    near = box("DepthBeforeNear", (0.01, 0, -0.2))
    far = box("DepthBeyondFar", (2, 0, -8))
    behind = box("DepthBehindCamera", (0, 0, 1))
    scene.view_layers[0].update()

    def depths(obj):
        return [world_to_camera_view(scene, camera, obj.matrix_world @ Vector(p)).z for p in obj.bound_box]

    ctx.require("Blender confirms the analytic near, far, behind, and spanning fixtures",
                max(depths(near)) < 0.5 and min(depths(far)) > 6.0 and max(depths(behind)) < 0
                and all(z < 0.5 or z > 6.0 for z in depths(across))
                and min(depths(across)) < 0.5 < 6.0 < max(depths(across)))
    expected = sorted([front.name, across.name])
    spec = {"from": [0, 0, 0], "look_at": [0, 0, -1], "width": 128, "height": 128, "lens": 50,
            "sensor": 36, "clip_start": 0.5, "clip_end": 6, "sensor_fit": "AUTO", "ortho_scale": 6,
            "shift_x": 0, "shift_y": 0}
    for ortho in (False, True):
        data.type = "ORTHO" if ortho else "PERSP"
        settings = {**spec, "ortho": ortho}
        evaluated = bpy.context.evaluated_depsgraph_get()
        native = (camera.matrix_world.inverted(), camera.calc_matrix_camera(evaluated, x=128, y=128))
        for mode, matrices in (("custom", (None, None)), ("evaluated camera", native)):
            names, margin = diag["objects_in_frame"](settings, *matrices)
            ctx.check("depth-cull keeps only render-depth candidates (%s/%s)" % (data.type, mode),
                      sorted(names) == expected and margin is not None, {"names": names, "margin_px": margin})
            near.hide_render = far.hide_render = behind.hide_render = True
            try:
                _, visible_margin = diag["objects_in_frame"](settings, *matrices)
                ctx.check("clipped geometry cannot change the visible candidates' margin (%s/%s)" % (data.type, mode),
                          margin == visible_margin, {"margin_px": margin, "visible_margin_px": visible_margin})
            finally:
                near.hide_render = far.hide_render = behind.hide_render = False
            front.hide_render = across.hide_render = True
            try:
                only_clipped, no_margin = diag["objects_in_frame"](settings, *matrices)
                ctx.check("clipped geometry cannot supply a framing margin (%s/%s)" % (data.type, mode),
                          only_clipped == [] and no_margin is None, {"names": only_clipped, "margin_px": no_margin})
            finally:
                front.hide_render = across.hide_render = False


def test_frame_diagnostics_keep_bounds_that_span_the_camera_frame(ctx):
    from bpy_extras.object_utils import world_to_camera_view
    from mathutils import Vector

    scene = bpy.context.scene
    diag = ctx.api("view")["diagnostics"]
    bpy.ops.object.camera_add()
    camera = bpy.context.object
    camera.data.lens, camera.data.ortho_scale = 50, 4
    camera.data.clip_start, camera.data.clip_end = 0.1, 30
    scene.render.resolution_x = scene.render.resolution_y = 64

    def box(name, center, dimensions):
        bpy.ops.mesh.primitive_cube_add(size=1, location=center)
        obj = bpy.context.object
        obj.name, obj.scale = name, dimensions
        return obj

    slat = box("SlatSpanningFrame", (0, 0, -5), (12, 1.5, 0.1))
    inside = box("CenteredInset", (0, 0, -7), (0.25, 0.25, 0.25))
    edge = box("WithinLateralAllowance", (2.12, 0.0, -5), (0.08, 0.08, 0.1))
    box("FullyOutsideRight", (6, 2, -5), (1, 1, 1))
    box("BehindCamera", (0, 0, 2), (1, 1, 1))
    scene.view_layers[0].update()
    spec = {"from": [0, 0, 0], "look_at": [0, 0, -1], "width": 64, "height": 64, "lens": 50,
            "sensor": 36, "clip_start": 0.1, "clip_end": 30, "sensor_fit": "AUTO", "ortho_scale": 4,
            "shift_x": 0, "shift_y": 0}
    for mode in ("PERSP", "ORTHO"):
        camera.data.type = mode
        settings = {**spec, "ortho": mode == "ORTHO"}
        evaluated = bpy.context.evaluated_depsgraph_get()
        native = (camera.matrix_world.inverted(), camera.calc_matrix_camera(evaluated, x=64, y=64))
        points = [world_to_camera_view(scene, camera, slat.matrix_world @ Vector(p)) for p in slat.bound_box]
        ctx.require("slat straddles the two lateral planes with no detectable corner (%s)" % mode,
                    min(p.x for p in points) < -0.1 and max(p.x for p in points) > 1.1
                    and all(p.x < -0.1 or p.x > 1.1 for p in points))
        for source, matrices in (("evaluated", native), ("custom", (None, None))):
            slat.hide_render = inside.hide_render = False
            edge.hide_render = True
            names, margin = diag["objects_in_frame"](settings, *matrices)
            ctx.check("spanning slat stays a boundary candidate (%s/%s)" % (mode, source),
                      set(names) == {slat.name, inside.name} and margin == 0, (names, margin))

            slat.hide_render = True
            names, margin = diag["objects_in_frame"](settings, *matrices)
            ctx.check("only the centered control has a proven positive margin (%s/%s)" % (mode, source),
                      names == [inside.name] and margin is not None and margin > 0, (names, margin))

            inside.hide_render = True
            names, margin = diag["objects_in_frame"](settings, *matrices)
            ctx.check("outside and behind are not framing candidates (%s/%s)" % (mode, source),
                      names == [] and margin is None, (names, margin))

            edge.hide_render = False
            names, margin = diag["objects_in_frame"](settings, *matrices)
            ctx.check("ten-percent lateral allowance still admits nearby offscreen bounds (%s/%s)" % (mode, source),
                      names == [edge.name] and margin is not None and margin < 0, (names, margin))
    warning = diag["empty_frame_note"]
    ctx.check("empty bounds cannot override a visibly nonempty frame", warning(0.375, None, spec, []) is None)
    ctx.check("an actually empty frame still warns",
              (warning(0.0, None, spec, []) or {}).get("code") == "frame_looks_empty")


def test_nonfinite_projection_is_rejected_before_drawing(ctx):
    from unittest.mock import patch

    from runtime.py.render import view

    api = ctx.api("view")

    def reject_json_constant(token):
        raise ValueError("Nonstandard JSON from the view API: " + token)

    # The JSON strings are admitted by the public numeric normalization; no artificial matrix injection.
    for field, value in (("clip_end", "inf"), ("clip_start", "nan")):
        path = ctx.test_dir / field / "should-not-render.png"
        invalid = {"mode": "render", field: value, "path": str(path)}
        encoded = json.dumps(invalid)
        try:
            matrices = json.loads(api["matrices"](encoded), parse_constant=reject_json_constant)
        except ValueError as err:
            ctx.check("projection diagnostics return strict failure JSON (%s)" % field, False, str(err))
        else:
            ctx.check("projection diagnostics return strict failure JSON (%s)" % field,
                      matrices.get("ok") is False and matrices.get("code") == "invalid_params"
                      and matrices.get("verdict_reason") == "invalid_projection" and matrices.get("field") == field,
                      matrices)

        with patch.object(view, "_capture_render", side_effect=AssertionError("invalid projection reached draw")) as draw:
            try:
                capture = json.loads(api["capture"](encoded), parse_constant=reject_json_constant)
            except (AssertionError, ValueError) as err:
                ctx.check("capture refuses the invalid projection without side effects (%s)" % field, False, str(err))
            else:
                ctx.check("capture refuses the invalid projection without side effects (%s)" % field,
                          capture.get("ok") is False and capture.get("code") == "invalid_params"
                          and capture.get("verdict_reason") == "invalid_projection" and capture.get("field") == field
                          and draw.call_count == 0 and not path.parent.exists(), capture)
