# -*- coding: utf-8 -*-
"""Public view API assembly, selftest, help, and view_capture port registration."""
import json
import os

import bpy

from .capture import capture
from .common import EMPTY_PNG_BYTES, VIEW_VERSION, WIN_DEFAULT, _hook, _j, _kernel, _kit, targets, write_png
from .diag import _coverage, _empty_frame_note, _objects_in_frame, _scene_bbox
from .gui import gui_frame, gui_help, gui_open, gui_shading
from .host import host_capture, host_pick, host_scene_items
from .isolation import (ISO_PREFIX, ISO_VERSION, iso_begin, iso_close, iso_end, iso_open, iso_scope,
                        iso_self_check, iso_status)
from .matrices import make_proj_matrix, make_view_matrix, matrices_json
from .readback import _offscreen_read, readback_probe


def selftest():
    """无需 GUI 的自检：GPUOffScreen 清屏 → 读回 → 直写 PNG → 校验字节（后台 -b 也能跑）。"""
    import gpu
    out = {}
    try:
        gpu.init()
        out["gpu_init"] = "ok"
    except Exception as e:
        out["gpu_init"] = "ERR " + str(e)[:120]
    out["readback_probe"] = _hook("readback_probe", readback_probe)(force=True, cache={})
    out["readback_ok"] = bool(out["readback_probe"].get("ok"))
    from mathutils import Vector
    cam_data = bpy.data.cameras.new("st")
    cam = bpy.data.objects.new("st", cam_data)
    bpy.context.scene.collection.objects.link(cam)
    make_vm = _hook("make_view_matrix", make_view_matrix)
    make_pm = _hook("make_proj_matrix", make_proj_matrix)
    try:
        cam_data.lens = 50.0
        cam.location = (6.0, -4.0, 3.5)
        cam.rotation_euler = (Vector((0, 0, 1)) - Vector(cam.location)).to_track_quat("-Z", "Y").to_euler()
        bpy.context.view_layer.update()
        dg = bpy.context.evaluated_depsgraph_get()
        ref = cam.calc_matrix_camera(dg, x=1920, y=1080)
        mine = make_pm(1920, 1080, 50.0, 36.0, cam_data.clip_start, cam_data.clip_end)
        out["proj_max_delta"] = max(abs(a - b) for ra, rb in zip([list(r) for r in ref], [list(r) for r in mine])
                                    for a, b in zip(ra, rb))
        vref = cam.matrix_world.inverted()
        vmine = make_vm((6.0, -4.0, 3.5), (0.0, 0.0, 1.0))
        out["view_max_delta"] = max(abs(a - b) for ra, rb in zip([list(r) for r in vref], [list(r) for r in vmine])
                                    for a, b in zip(ra, rb))
        cam_data.type = "ORTHO"; cam_data.ortho_scale = 12.0
        bpy.context.view_layer.update(); dg = bpy.context.evaluated_depsgraph_get()
        oref = cam.calc_matrix_camera(dg, x=1920, y=1080)
        omine = make_pm(1920, 1080, ortho=True, ortho_scale=12.0)
        out["ortho_max_delta"] = max(abs(a - b) for ra, rb in zip([list(r) for r in oref], [list(r) for r in omine])
                                     for a, b in zip(ra, rb))
    finally:
        bpy.data.objects.remove(cam, do_unlink=True)
        bpy.data.cameras.remove(cam_data)
    W, H = 96, 54
    rgba = _hook("_offscreen_read", _offscreen_read)(W, H, (25 / 255.0, 153 / 255.0, 51 / 255.0, 1.0))
    win_def = _hook("WIN_DEFAULT", WIN_DEFAULT)
    p = os.path.join(os.path.dirname(win_def), "dsh_view_selftest.png")
    out["png_bytes"] = _hook("write_png", write_png)(p, W, H, rgba)
    out["png_path"] = p
    out["first_px"] = list(rgba[:4])
    out["ok"] = (out.get("proj_max_delta", 9) < 1e-5 and out.get("view_max_delta", 9) < 1e-5
                 and out.get("ortho_max_delta", 9) < 1e-5 and out["first_px"] == [25, 153, 51, 255])
    return _j(out)


def help():
    return _j({
        "version": VIEW_VERSION,
        "capture": "capture({from, look_at, lens, ortho, ortho_scale, width, height, shading, overlays, preset, mode, path})",
        "fields": {
            "from / look_at": "世界坐标 [x,y,z]（必给）",
            "lens / sensor_width": "焦距 mm / 传感器宽 mm（默认 50 / 36，AUTO 贴长边）",
            "ortho / ortho_scale": "正交开关与尺度（贴长边）",
            "width / height": "出图分辨率（16..4096）",
            "shading": "WIREFRAME/SOLID/MATERIAL/RENDERED —— 临时切换视口着色，出图后还原（MATERIAL = type SOLID + color_type MATERIAL，Blender 5.3 的 shading.type 无 MATERIAL）",
            "overlays": "true/false 临时开关覆盖物（网格/坐标轴/gizmo），出图后还原",
            "preset": "inspection —— 只读高对比检视（Cavity+轮廓线+灰模+线框）；出图后逐项还原并回读校验，失败 verdict=degraded + warning；不与 shading/overlays 同给",
            "mode": "viewport（默认，指定机位零场景改动）/ current（用户视口朝向，按目标宽高重算投影）"
                    " / camera（当前帧 evaluated 相机；不改 scene.camera/帧/选择；输出渲染比例）/ render（临时相机 + render.opengl）",
            "camera": "mode=camera 时的相机：true=scene.camera，或对象名（data 必须是 CAMERA）",
            "max_size": "mode=camera 时最长边像素（默认 1024；按渲染比例算另一条边）",
            "color_management": "默认 true（出图带色彩管理，所见即所得）",
            "background": "默认 true（画世界背景）",
            "path": "输出 PNG 的路径（Blender 侧可见；默认取配置的工作目录，兜底用系统临时目录）",
        },
        "others": {"matrices": "只算矩阵不出图", "targets": "列出可用的 3D 视口", "selftest": "无 GUI 自检",
                   "gui_frame": "GUI 原语：框选对象/全场景（blender_py 里 screen 为 None 做不到）",
                   "gui_shading": "GUI 原语：切视口着色 WIREFRAME/SOLID/MATERIAL/RENDERED（MATERIAL 映射为 SOLID + color_type MATERIAL）",
                   "gui_open": "GUI 原语：打开 .blend（⚠ 替换当前文件）", "gui_help": "GUI 原语速查",
                   "host_capture": "宿主面板：抓当前 GUI 视口帧（region_3d 矩阵 + PNG；零视口改动）",
                   "host_pick": "宿主面板：归一化点击 → ray_cast 命中对象（先校验 file/scene 错配）",
                   "host_scene_items": "宿主面板：@ 提及数据源（objects/materials/collections）",
                   "isolation": ("只读出图隔离装置（issue #35）：在临时 ViewLayer %s 上做集合排除/对象兜底，"
                                 "主 ViewLayer 的集合与对象显隐零污染；异常退出也删层并还原"
                                 "（iso_begin/iso_end、iso_scope、iso_open/iso_close、iso_status）"
                                 % ISO_PREFIX)},
        "diagnostics_v3": {
            "coverage_estimate": "画面里非底色像素占比（子采样）—— 用来判'自定义视角是不是瞄空了'",
            "scene_bbox": "当前场景可见 mesh 的世界 bbox（center/span）—— 瞄空时按它重设 look_at",
            "objects_in_frame": "包围盒经六个裁剪面估计的入框候选（含约 10% 侧边余量）；不表示像素可见或未被遮挡",
            "min_margin_px": "估计的最小边距；跨边或无法从角点判定时可为 0，负值表示边外，未诊断或无候选为 null",
            "warning": "coverage ≤ 0.004 时给 {code:'frame_looks_empty', suggest:{from,look_at,lens}}，直接照它再出一次",
            "when": "v0.9.4 起**默认不跑**（回执里 diagnostics=false 且三项为 null）；"
                    "PNG < %d 字节（近空帧）自动补跑；spec.diagnostics=true 可强制每次都跑。"
                    "实测省 45 ms（空场景）～488 ms（2240×1260）/次" % EMPTY_PNG_BYTES,
        },
        "notes": "viewport 模式完全不改场景（物体/相机/选择都不动）；render 模式临时加相机，结束即删并逐项还原渲染设置",
        "readback": {
            "probe": "首次捕获前做一次 8×8 纯红 clear → 读回 → 判 R 是否显著高于 G/B（按进程缓存）",
            "codes": "ok / blank / channel_collapse / noise / not_red / buffer_size / probe_error"
                     "（probe_error 不缓存：那是'还不知道'，不是'读回坏了'）",
            "fallback": "探针不可信或离屏绘制抛异常 → viewport / current / camera 统一下沉 render.opengl；"
                        "回执 meta.fallback_from = readback_probe:<code> — <why> 或 <mode>_error: …",
            "evidence": "回执 meta.readback_probe 带 ok/code/why/stats/ms/cached，不让花屏静默通过",
            "framing": "current / camera 兜底时从 vm/pm 反解临时相机（meta.framing_inverse=ok）；"
                       "反解不出可信机位则 fail-closed：ok:false + error=framing_unavailable: <原因> + hint",
            "selftest": "selftest() 里带 readback_probe / readback_ok（真机自检需要 GPU；CI 侧用单测驱动）",
            "verdict": "回执 verdict=pass|degraded|fail：degraded = 这一帧不是原路径出的（原因见 meta.fallback_from）",
        },
    })


# ---- 端口（provider 端口倒置）：core 的 c_evidence 只 call_port("view_capture") ----
# 注册点就在提供方自己的模块尾：谁 preload/ensureView 了 view，谁就登记；没加载 = 端口不存在 =
# 消费方 fail-closed（core 不再出现 render 的私有 API 名，core → render 的 2-环断在调用侧）。
def _port_capture(payload):
    """端口 view_capture：dict 与 JSON 文本两种入参归一后交给 capture（引擎直调走 JSON，进程内走 dict）。"""
    spec = json.loads(payload) if isinstance(payload, str) else payload
    return capture(spec if spec is not None else {})


def _port_isolation(payload):
    """端口 view_isolation：给其它域提供只读隔离句柄（消费方只认识端口，不取 K.dsh_view_api）。

    open/close/status 复用 iso_open/iso_close/iso_status 的句柄表；scene 对象只在进程内直调时
    随 payload 传入（JSON 文本调用没有 scene 时走 bpy.context.scene）。
    """
    data = json.loads(payload) if isinstance(payload, str) else payload
    if not isinstance(data, dict):
        return {"ok": False, "verdict": "fail", "error": "view_isolation payload 必须是对象"}
    op = str(data.get("op") or "")
    if op == "open":
        return iso_open(
            keep=data.get("keep"),
            tag=str(data.get("tag") or ""),
            key=data.get("key"),
            scene=data.get("scene"),
        )
    if op == "close":
        return iso_close(data.get("key"))
    if op == "status":
        return iso_status()
    return {"ok": False, "verdict": "fail", "error": "view_isolation 未知 op：%r" % (op,)}


def register_view_api():
    """Bind K.dsh_view_api and register the view_capture port on the active kernel."""
    kit = _kit()
    K = _kernel()
    if K is not None:
        K.dsh_view_api = kit.Api({
            "version": VIEW_VERSION, "capture": capture, "matrices": matrices_json,
            "targets": targets, "selftest": selftest, "help": help,
            "gui_frame": gui_frame, "gui_shading": gui_shading, "gui_open": gui_open,
            "gui_help": gui_help,
            "host_capture": host_capture, "host_pick": host_pick,
            "host_scene_items": host_scene_items,
            "diagnostics": {
                "scene_bbox": _scene_bbox, "coverage": _coverage,
                "objects_in_frame": _objects_in_frame,
                "empty_frame_note": _empty_frame_note,
                "empty_png_bytes": EMPTY_PNG_BYTES,
            },
            # ---- issue #35 PR2：只读出图临时 ViewLayer 隔离（主 ViewLayer 零污染）
            "isolation": {
                "version": ISO_VERSION, "prefix": ISO_PREFIX,
                "begin": iso_begin, "end": iso_end, "scope": iso_scope,
                "open": iso_open, "close": iso_close, "status": iso_status,
                "self_check": iso_self_check,
            },
        })
    kit.register_port("view_capture", _port_capture, VIEW_VERSION)
    kit.register_port("view_isolation", _port_isolation, ISO_VERSION)


register_view_api()
