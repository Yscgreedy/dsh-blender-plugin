# -*- coding: utf-8 -*-
"""上游整合 A4 材质与渲染守卫（原 upstream_integration_selftest.py 拆分）.

Split from the archived upstream_integration_selftest.py by T11a; T11b.8 runs it through
the native runner. The support module binds K and the original helper names to ctx.
"""
from __future__ import annotations

import json

import bpy

import support as U
from support import PREFIX, api, chk



def t_material():
    """材质链路：展 UV → material_build → apply → scan → bake（AO 128px）→ 断言贴图落盘。"""
    import shutil as _shutil
    import tempfile as _tempfile
    import bmesh as _bm
    me = bpy.data.meshes.new(PREFIX + "mat")
    ob = bpy.data.objects.new(PREFIX + "mat", me)
    bpy.context.scene.collection.objects.link(ob)
    bm = _bm.new()
    _bm.ops.create_cube(bm, size=1.0)
    bm.to_mesh(me)
    bm.free()
    bpy.context.view_layer.objects.active = ob
    ob.select_set(True)
    od = _tempfile.mkdtemp(prefix="dsh-mat-selftest-")
    try:
        r_uv = api("uv")("smart_project", {"objects": [ob.name], "angle_limit": 66})
        chk("材质链路前置：UV 展好", r_uv.get("ok"), r_uv)
        b = api("material")("build", {"name": PREFIX + "M", "preset": "metal_brushed",
                                      "params": {"base_color": [0.4, 0.42, 0.45], "scale": 200}})
        chk("material_build 建出程序化节点图（节点与连线都 >=5）",
            b.get("ok") and (b.get("nodes") or 0) >= 5 and (b.get("links") or 0) >= 5, b)
        a = api("material")("apply", {"material": PREFIX + "M", "objects": [ob.name]})
        chk("material_apply 套到对象", a.get("ok"), a)
        s = api("material")("scan", {"materials": [PREFIX + "M"]})
        row = (s.get("materials") or [{}])[0]
        chk("material_scan 报 procedural 与 needs_uv", bool(row.get("procedural")) and bool(row.get("needs_uv")), row)
        bk = api("material")("bake", {"objects": [ob.name], "bake_type": "AO", "resolution": 128,
                                      "samples": 4, "outdir": od})
        imgs = ((bk.get("objects") or [{}])[0].get("images") or [{}])
        chk("material_bake 烘出 AO 贴图并落盘（bytes>0）",
            bk.get("ok") and (imgs[0].get("bytes") or 0) > 0, {"ok": bk.get("ok"), "img": imgs[0]})
        chk("未知 preset 要回允许列表", api("material")("build", {"name": PREFIX + "X", "preset": "nope"}).get("ok") is False)
        chk("bake_type 写错要回允许列表",
            "允许" in json.dumps(api("material")("bake", {"objects": [ob.name], "bake_type": "NOPE"}), ensure_ascii=False))
    finally:
        _shutil.rmtree(od, ignore_errors=True)


def t_render_guard():
    """渲染状态跟踪：install → idle → mark → 磁盘标记为 rendering → clear → 标记消失。
    注意：guard 的 API 挂在 K.dsh_render_guard（名字里没有 _api 后缀，见 render_guard.py 尾部）。"""
    rg = getattr(U.K, "dsh_render_guard", None)
    if rg is None:
        raise RuntimeError("模块没注入：K.dsh_render_guard（preload 里漏了 render_guard？）")
    r = rg("install", {})
    chk("render_guard 安装 4 个 handler", r.get("ok") and r.get("installed")
        and all(int(v) >= 1 for v in (r.get("handlers") or {}).values()), r.get("handlers"))
    st = rg("state", {})
    chk("初始状态 idle（无标记）", st.get("ok") and (st.get("local") or {}).get("state") == "idle", st.get("local"))
    rg("mark", {})
    st2 = rg("state", {})
    chk("mark 后标记文件为 rendering", (st2.get("flag") or {}).get("state") == "rendering", st2.get("flag"))
    rg("clear", {"why": "selftest"})
    st3 = rg("state", {})
    chk("clear 后标记消失且 state 归 idle",
        st3.get("flag") is None and (st3.get("local") or {}).get("state") == "idle", st3.get("local"))



def test_material_render(ctx):
    U.bind(ctx)
    U.run([t_material, t_render_guard], "上游整合 A4 材质与渲染守卫（原 upstream_integration_selftest.py 拆分）")


def _bake_plane(name, *, uv=True, material=True, hide_render=False):
    mesh = bpy.data.meshes.new(PREFIX + name)
    mesh.from_pydata([(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)], [], [(0, 1, 2, 3)])
    ob = bpy.data.objects.new(PREFIX + name, mesh)
    bpy.context.scene.collection.objects.link(ob)
    if uv:
        layer = mesh.uv_layers.new(name="Bake")
        for li, point in zip(mesh.polygons[0].loop_indices,
                             ((0.25, 0.25), (0.75, 0.25), (0.75, 0.75), (0.25, 0.75))):
            layer.data[li].uv = point
    if material:
        mat = bpy.data.materials.new(PREFIX + name + "_mat")
        mat.use_nodes = True
        mesh.materials.append(mat)
    ob.hide_render = hide_render
    bpy.context.view_layer.update()
    return ob


def _set_bake_sentinels():
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_EEVEE" if bpy.app.version >= (5, 0, 0) else "BLENDER_EEVEE_NEXT"
    scene.cycles.bake_type = "ROUGHNESS"
    scene.cycles.samples = 37
    scene.cycles.use_denoising = False
    scene.render.bake.margin = 5
    scene.render.bake.use_clear = False
    scene.render.bake.use_pass_direct = True
    scene.render.bake.use_pass_indirect = True
    scene.render.bake.use_pass_color = False
    return _bake_sentinels()


def _bake_sentinels():
    scene = bpy.context.scene
    bake = scene.render.bake
    return {
        "engine": scene.render.engine,
        "bake_type": scene.cycles.bake_type,
        "samples": scene.cycles.samples,
        "use_denoising": scene.cycles.use_denoising,
        "margin": bake.margin,
        "use_clear": bake.use_clear,
        "use_pass_direct": bake.use_pass_direct,
        "use_pass_indirect": bake.use_pass_indirect,
        "use_pass_color": bake.use_pass_color,
    }


def _call_bake(ctx, ob, kind, *, save=False):
    return json.loads(ctx.api("material")["dispatch"]("bake", json.dumps({
        "objects": [ob.name], "bake_type": kind, "resolution": 32,
        "samples": 2, "margin": 0, "save": save, "outdir": str(ctx.test_dir),
    })))


def _rgb_pixel(image, x, y):
    offset = (y * image.size[0] + x) * image.channels
    return tuple(float(v) for v in image.pixels[offset:offset + 3])


def test_material_bake_restores_render_state_and_normal_ao_pixels(ctx):
    from pathlib import Path
    for kind in ("AO", "NORMAL"):
        ob = _bake_plane("bake_" + kind)
        before = _set_bake_sentinels()
        result = _call_bake(ctx, ob, kind, save=True)
        ctx.require(kind + " bake completes via material dispatch", result.get("ok"), result)
        item = result["objects"][0]["images"][0]
        ctx.check(kind + " actual exported PNG signature/length",
                  item["ok"] and item["bytes"] == Path(item["path"]).stat().st_size
                  and Path(item["path"]).read_bytes()[:8] == b'\x89PNG\r\n\x1a\n', item)
        image = bpy.data.images[item["image"]]
        inside = _rgb_pixel(image, 16, 16)
        outside = _rgb_pixel(image, 2, 2)
        if kind == "AO":
            ctx.check("AO inside known inset UV plane is bright",
                      min(inside) > 0.9, {"inside": inside, "outside": outside})
        else:
            ctx.check("flat +Z tangent normal is neutral XY and positive Z in known UV coverage",
                      0.4 < inside[0] < 0.8 and 0.4 < inside[1] < 0.8 and inside[2] > 0.9,
                      {"inside": inside, "outside": outside})
        # A known analytic UV rectangle controls where we sample; outside is
        # deliberately not treated as a ray miss or a black-spot assertion.
        print("BAKE_PIXELS " + json.dumps({"type": kind, "inside": inside, "outside": outside}))
        ctx.check(kind + " restores every render setting that bake temporarily changes",
                  _bake_sentinels() == before, {"before": before, "after": _bake_sentinels()})


def test_material_bake_restores_render_state_on_rejection_or_failed_op(ctx):
    missing_uv = _bake_plane("missing_uv", uv=False)
    missing_mat = _bake_plane("missing_mat", material=False)
    hidden = _bake_plane("render_disabled", hide_render=True)
    for ob, error_hint in ((missing_uv, "没有 UV"), (missing_mat, "没有材质"),
                           (hidden, None)):
        before = _set_bake_sentinels()
        result = _call_bake(ctx, ob, "NORMAL")
        if error_hint is not None:
            ctx.check("precondition rejected: " + error_hint,
                      result.get("ok") is False and error_hint in result["objects"][0]["error"], result)
        else:
            ctx.check("real render-disabled target does not report a successful bake",
                      result.get("ok") is False, result)
        ctx.check("render state restoration on " + ob.name,
                  _bake_sentinels() == before, {"before": before, "after": _bake_sentinels()})


def test_material_bake_setup_failure_restores_render_state_and_keeps_error(ctx):
    ob = _bake_plane("injected_setup_failure")
    before = _set_bake_sentinels()
    namespace = ctx.api("material")["bake"].__globals__
    configure = namespace["_configure_bake_settings"]
    restore = namespace["_restore_bake_settings"]
    observed = []

    def fail_after_setup(*args):
        configure(*args)
        observed.append(_bake_sentinels())
        raise RuntimeError("synthetic setup failure after real scene setting changes")

    def restore_then_report_failure(changed):
        return restore(changed) + [{"setting": "synthetic_restore", "error": "controlled restore report"}]

    namespace["_configure_bake_settings"] = fail_after_setup
    try:
        result = _call_bake(ctx, ob, "NORMAL")
        ctx.check("setup control actually reached changed Blender scene settings",
                  bool(observed) and observed[-1]["engine"] == "CYCLES"
                  and observed[-1]["samples"] == 2
                  and all(value != before[name] for name, value in observed[-1].items()), observed)
        ctx.check("setup failure keeps original error and restores actual settings",
                  result.get("ok") is False and "synthetic setup failure" in result["error"]
                  and _bake_sentinels() == before and "restore_errors" not in result, result)
        namespace["_restore_bake_settings"] = restore_then_report_failure
        result = _call_bake(ctx, ob, "NORMAL")
        ctx.check("a cleanup report cannot mask the primary setup failure",
                  result.get("ok") is False and "synthetic setup failure" in result["error"]
                  and result["restore_errors"] == [
                      {"setting": "synthetic_restore", "error": "controlled restore report"}
                  ] and _bake_sentinels() == before, result)
        namespace["_configure_bake_settings"] = configure
        succeeded_with_failed_restore = _call_bake(ctx, ob, "NORMAL")
        ctx.check("restore failure makes the top verdict false without discarding a completed bake row",
                  succeeded_with_failed_restore.get("ok") is False
                  and succeeded_with_failed_restore["objects"][0]["ok"] is True
                  and succeeded_with_failed_restore["objects"][0]["images"][0]["ok"] is True
                  and succeeded_with_failed_restore["restore_errors"][0]["setting"] == "synthetic_restore"
                  and _bake_sentinels() == before, succeeded_with_failed_restore)
    finally:
        namespace["_configure_bake_settings"] = configure
        namespace["_restore_bake_settings"] = restore


def test_material_bake_cancelled_operator_is_not_a_success_receipt(ctx):
    from types import SimpleNamespace
    ob = _bake_plane("cancelled_operator")
    before = _set_bake_sentinels()
    namespace = ctx.api("material")["bake"].__globals__
    original = namespace["bpy"]
    calls = []

    def cancelled(**kwargs):
        calls.append(kwargs)
        return {"CANCELLED"}

    # Real Blender scene, material and image setup, with just this final
    # operator return value injected. Do not claim this is a native ray miss.
    namespace["bpy"] = SimpleNamespace(
        context=bpy.context, data=bpy.data,
        ops=SimpleNamespace(object=SimpleNamespace(bake=cancelled)),
    )
    try:
        result = _call_bake(ctx, ob, "NORMAL", save=True)
    finally:
        namespace["bpy"] = original
    ctx.check("cancelled operator produces failed row and no output PNG",
              len(calls) == 1 and result.get("ok") is False
              and result["objects"][0]["images"][0]["ok"] is False
              and "CANCELLED" in result["objects"][0]["images"][0]["error"]
              and not list(ctx.test_dir.glob("*.png")), result)
    ctx.check("cancelled operator path still restores all render state",
              _bake_sentinels() == before, _bake_sentinels())


def test_material_bake_restoration_continues_after_individual_property_failure(ctx):
    from types import SimpleNamespace

    class FailingRestore:
        @property
        def value(self):
            return 10

        @value.setter
        def value(self, _value):
            raise RuntimeError("controlled property setter failure")

    restore = ctx.api("material")["bake"].__globals__["_restore_bake_settings"]
    holder = SimpleNamespace(value=9)
    errors = restore([(holder, "value", 1), (FailingRestore(), "value", 2)])
    ctx.check("restore tries remaining setting even when the first setter fails",
              holder.value == 1 and len(errors) == 1
              and errors[0]["setting"] == "value" and "controlled property setter failure" in errors[0]["error"],
              errors)


def test_material_bake_unexpected_target_exception_restores_state(ctx):
    ob = _bake_plane("injected_target_failure")
    before = _set_bake_sentinels()
    namespace = ctx.api("material")["bake"].__globals__
    original = namespace["_bake_target"]
    restore = namespace["_restore_bake_settings"]

    def fail_target(*_args):
        raise RuntimeError("controlled unexpected target failure")

    def fail_type(*_args):
        raise TypeError("controlled unexpected type failure")

    def restore_then_report_failure(changed):
        return restore(changed) + [{"setting": "synthetic_restore", "error": "controlled restore report"}]

    namespace["_bake_target"] = fail_target
    try:
        result = _call_bake(ctx, ob, "AO")
        ctx.check("unexpected target exception survives dispatch and restores real scene settings",
                  result.get("ok") is False and "controlled unexpected target failure" in result["error"]
                  and _bake_sentinels() == before and "restore_errors" not in result, result)
        direct_error = None
        try:
            ctx.api("material")["bake"](objects=[ob.name], bake_type="AO", resolution=32,
                                        samples=2, margin=0, save=False)
        except RuntimeError as e:
            direct_error = e
        ctx.check("normal direct-call exception remains original type and message",
                  type(direct_error) is RuntimeError and str(direct_error) == "controlled unexpected target failure"
                  and _bake_sentinels() == before, direct_error)
        namespace["_restore_bake_settings"] = restore_then_report_failure
        combined = _call_bake(ctx, ob, "AO")
        ctx.check("unexpected target exception and cleanup error are both reported",
                  combined.get("ok") is False
                  and combined.get("error") == "RuntimeError: controlled unexpected target failure"
                  and combined.get("op") == "bake"
                  and combined.get("restore_errors") == [
                      {"setting": "synthetic_restore", "error": "controlled restore report"}
                  ] and _bake_sentinels() == before, combined)
        namespace["_bake_target"] = fail_type
        typed = _call_bake(ctx, ob, "AO")
        ctx.check("compound TypeError preserves existing argument-error help",
                  typed.get("ok") is False and "参数不匹配: controlled unexpected type failure" == typed.get("error")
                  and typed.get("op") == "bake" and "help" in typed
                  and typed.get("restore_errors") == combined.get("restore_errors")
                  and typed.get("restore_errors") is not None and _bake_sentinels() == before, typed)
    finally:
        namespace["_bake_target"] = original
        namespace["_restore_bake_settings"] = restore


def test_material_bake_partial_setup_setter_failure_restores_only_attempted_properties(ctx):
    from types import SimpleNamespace

    class PartialCycles:
        def __init__(self):
            self.bake_type = "ROUGHNESS"
            self._samples = 37
            self.use_denoising = False

        @property
        def samples(self):
            return self._samples

        @samples.setter
        def samples(self, value):
            self._samples = value
            if value == 2:
                raise RuntimeError("controlled setter failure after mutating value")

    cycles = PartialCycles()
    bake = SimpleNamespace(margin=5, use_clear=False, use_pass_direct=True,
                           use_pass_indirect=True, use_pass_color=False)
    render = SimpleNamespace(engine="ORIGINAL", bake=bake)
    scene = SimpleNamespace(render=render, cycles=cycles)
    namespace = ctx.api("material")["bake"].__globals__
    configure = namespace["_configure_bake_settings"]
    restore = namespace["_restore_bake_settings"]
    changed = []
    error = None
    try:
        configure(scene, "NORMAL", 2, 0, True, changed)
    except RuntimeError as e:
        error = e
    ctx.check("mid-setup fault occurs after engine/type and its own value were changed",
              error is not None and render.engine == "CYCLES" and cycles.bake_type == "NORMAL"
              and cycles.samples == 2 and [attr for _, attr, _ in changed] == ["engine", "bake_type", "samples"]
              and cycles.use_denoising is False and bake.margin == 5 and bake.use_clear is False,
              [attr for _, attr, _ in changed])
    restored = restore(changed)
    ctx.check("restore includes setter that mutated then raised; later properties untouched",
              not restored and render.engine == "ORIGINAL" and cycles.bake_type == "ROUGHNESS"
              and cycles.samples == 37 and cycles.use_denoising is False and bake.margin == 5
              and bake.use_clear is False and bake.use_pass_direct and bake.use_pass_indirect
              and not bake.use_pass_color, restored)
