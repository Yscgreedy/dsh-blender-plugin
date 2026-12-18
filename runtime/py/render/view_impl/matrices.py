# -*- coding: utf-8 -*-
"""View/projection matrix construction, viewport/camera extraction, and matrix inversion."""
import json

import bpy

from .common import _hook, _j, _projection_input_error, _spec


def make_view_matrix(frm, look_at, up=(0.0, 0.0, 1.0)):
    """相机空间 → 与 cam.matrix_world.inverted() 一致（-Z 朝视线，Y 朝上）。"""
    from mathutils import Vector, Matrix
    frm = Vector(frm[:3])
    look = Vector(look_at[:3])
    d = look - frm
    if d.length < 1e-9:
        d = Vector((0.0, -1.0, 0.0))
    d.normalize()
    q = d.to_track_quat("-Z", "Y")
    return (Matrix.Translation(frm) @ q.to_matrix().to_4x4()).inverted()


def make_proj_matrix(w, h, lens=50.0, sensor=36.0, clip_start=0.1, clip_end=1000.0,
                     sensor_fit="AUTO", ortho=False, ortho_scale=1.0, shift_x=0.0, shift_y=0.0):
    """与 Object.calc_matrix_camera() 逐元素一致（landscape/portrait/ortho 均已对拍）。"""
    from mathutils import Matrix
    w = float(max(1, w)); h = float(max(1, h))
    fit = ("H" if w >= h else "V") if str(sensor_fit).upper().startswith("AUTO") else str(sensor_fit)[0].upper()
    if fit == "H":
        hx = sensor / 2.0
        hy = hx * (h / w)
    else:
        hy = sensor / 2.0
        hx = hy * (w / h)
    cs = float(clip_start); ce = float(clip_end)
    if ortho:
        sx = float(ortho_scale)
        x_extent = sx if fit == "H" else sx * (w / h)
        y_extent = sx * (h / w) if fit == "H" else sx
        p00 = 2.0 / x_extent; p11 = 2.0 / y_extent
        return Matrix(((p00, 0.0, 2.0 * float(shift_x), 0.0),
                       (0.0, p11, 2.0 * float(shift_y), 0.0),
                       (0.0, 0.0, -2.0 / (ce - cs), -(ce + cs) / (ce - cs)),
                       (0.0, 0.0, 0.0, 1.0)))
    p00 = lens / hx; p11 = lens / hy
    return Matrix(((p00, 0.0, 2.0 * float(shift_x), 0.0),
                   (0.0, p11, 2.0 * float(shift_y), 0.0),
                   (0.0, 0.0, -(ce + cs) / (ce - cs), -(2.0 * ce * cs) / (ce - cs)),
                   (0.0, 0.0, -1.0, 0.0)))


def matrices_json(spec_json):
    """只算矩阵，不出图（无 GUI 也能跑，便于对拍/调试）。"""
    s = _spec(json.loads(spec_json) if isinstance(spec_json, str) else spec_json)
    if error := _projection_input_error(s):
        return _j({**error, "mode": "matrices"})
    vm = _hook("make_view_matrix", make_view_matrix)(s["from"], s["look_at"])
    pm = _hook("make_proj_matrix", make_proj_matrix)(
        s["width"], s["height"], s["lens"], s["sensor"], s["clip_start"], s["clip_end"],
        s["sensor_fit"], s["ortho"], s["ortho_scale"], s["shift_x"], s["shift_y"])
    return _j({
        "ok": True, "width": s["width"], "height": s["height"], "mode": "matrices",
        "view_matrix": [[round(v, 6) for v in row] for row in vm],
        "proj_matrix": [[round(v, 6) for v in row] for row in pm],
        "spec": s,
    })


def _current_matrices(space, reg, w, h, clip_start=0.1):
    """mode=current：用户当前视口朝向 + 同一镜头参数，按目标宽高重算投影（不拉伸、不动视口）。"""
    r3d = space.region_3d
    if r3d is None:
        raise RuntimeError("当前 3D 视口没有 region_3d")
    vm = r3d.view_matrix.copy()
    cam = bpy.context.scene.camera
    proj = _hook("make_proj_matrix", make_proj_matrix)
    if r3d.view_perspective == "CAMERA" and cam is not None:
        cd = cam.data
        return vm, proj(w, h, cd.lens, cd.sensor_width, clip_start, 1000.0, cd.sensor_fit,
                        cd.type == "ORTHO", cd.ortho_scale, cd.shift_x, cd.shift_y)
    sensor = 36.0
    if getattr(space, "camera", None) is not None and getattr(space.camera, "data", None) is not None:
        sensor = float(space.camera.data.sensor_width)
    return vm, proj(w, h, float(getattr(space, "lens", 50.0)), sensor, clip_start, 1000.0, "AUTO",
                    r3d.is_perspective is False, float(r3d.view_distance), 0.0, 0.0)


def _camera_matrices(s, scene, cam):
    """mode=camera：当前帧 evaluated 相机（约束/驱动器已算好）→ 矩阵 + 渲染比例尺寸。"""
    from mathutils import Vector
    ctype = str(getattr(cam.data, "type", "") or "").upper()
    if ctype == "PANO":
        raise RuntimeError("unsupported: 全景相机（PANO）不支持 camera 捕获，请用 blender_job(action='submit', kind='render')")
    dg = bpy.context.evaluated_depsgraph_get()
    ce = cam.evaluated_get(dg)
    r = scene.render
    ax = (float(r.resolution_x) * float(getattr(r, "pixel_aspect_x", 1.0))) / max(
        1.0, float(r.resolution_y) * float(getattr(r, "pixel_aspect_y", 1.0)))
    if s.get("resize") and s.get("width") and s.get("height"):
        w, h = max(16, int(s["width"])), max(16, int(s["height"]))
    else:
        m = int(s.get("max_size") or 1024)
        w = m if ax >= 1.0 else max(16, int(round(m * ax)))
        h = max(16, int(round(m / ax))) if ax >= 1.0 else m
    loc = ce.matrix_world.translation
    fwd = ce.matrix_world.to_quaternion() @ Vector((0.0, 0.0, -1.0))
    s["from"] = [float(loc.x), float(loc.y), float(loc.z)]
    s["look_at"] = [float(loc.x + fwd.x), float(loc.y + fwd.y), float(loc.z + fwd.z)]
    s["lens"] = float(ce.data.lens)
    # 兜底时 render.opengl 要复刻同一台相机：sensor/fit 跟着真相机走，否则反解出来的
    # lens 会在 VERTICAL/HORIZONTAL 传感器贴合下差一个 aspect。
    s["sensor"] = float(getattr(ce.data, "sensor_width", 36.0) or 36.0)
    s["sensor_fit"] = str(getattr(ce.data, "sensor_fit", "AUTO") or "AUTO")
    return ce.matrix_world.inverted(), ce.calc_matrix_camera(dg, x=w, y=h), w, h, {
        "camera": str(cam.name), "frame": int(scene.frame_current), "pixel_aspect": round(float(ax), 6),
        "preview_only": True, "dof_ignored": bool(getattr(cam.data.dof, "use_dof", False)),
        "motion_blur_ignored": bool(getattr(r, "use_motion_blur", False))}


# ---------------------------------------------------------------- 反解：vm/pm → 临时相机

def _rows(m):
    """mathutils.Matrix / 嵌套序列 → 4×4 行列表（纯 Python，单测不需要 mathutils）。"""
    rows = [[float(v) for v in row] for row in m]
    if len(rows) < 4 or any(len(r) < 4 for r in rows[:4]):
        raise ValueError("需要 4×4 矩阵，拿到 %d 行" % len(rows))
    return [r[:4] for r in rows[:4]]


def camera_from_matrices(vm, pm, w, h, sensor=36.0, sensor_fit="AUTO"):
    """view/projection 矩阵 → 临时相机参数（current 模式没有 from/look_at，兜底只能靠它）。

    视图矩阵是刚体（旋转+平移），逆 = [Rᵀ | -Rᵀb]，所以 from = -Aᵀ·b、视线 = -A 的第三行；
    投影按 p00=lens/hx、p11=lens/hy（正交是 2/x_extent）反解 lens / ortho_scale / shift。
    与 make_view_matrix / make_proj_matrix 互为逆运算（单测用独立实现重算矩阵对拍）。
    """
    V = _rows(vm); P = _rows(pm)
    b = [V[0][3], V[1][3], V[2][3]]
    frm = [-sum(V[i][k] * b[i] for i in range(3)) for k in range(3)]
    fwd = [-V[2][0], -V[2][1], -V[2][2]]
    if sum(v * v for v in fwd) < 1e-12:
        raise ValueError("view 矩阵退化：视线方向长度为 0")
    fit = ("H" if w >= h else "V") if str(sensor_fit).upper().startswith("AUTO") else str(sensor_fit)[0].upper()
    p00, p11 = (P[0][0], P[1][1]) if fit == "H" else (P[1][1], P[0][0])
    if p00 == 0.0:
        raise ValueError("projection 矩阵退化：主对角元为 0")
    ortho = abs(P[3][3]) > 0.5
    lens = None if ortho else p00 * float(sensor) * 0.5
    scale = (2.0 / p00) if ortho else None
    return {"from": [round(v, 6) for v in frm],
            "look_at": [round(frm[i] + fwd[i], 6) for i in range(3)],
            "lens": None if lens is None else round(float(lens), 6),
            "ortho": ortho,
            "ortho_scale": None if scale is None else round(float(scale), 6),
            "shift_x": round(P[0][2] / 2.0, 6), "shift_y": round(P[1][2] / 2.0, 6),
            "sensor": float(sensor), "sensor_fit": "AUTO"}


def _frame_from_matrices(s, framing):
    """把 framing（{vm, pm, w, h}）反解回临时相机参数并写回 spec → 状态串（"ok" / "skipped: …" / "<异常>"）。

    状态串由调用方写进 meta.framing_inverse（只此一处）；失败时**不改 spec**，
    由 current / camera 分支据此 fail-closed，绝不拿默认机位出图。
    """
    vm = framing.get("vm") if framing else None
    pm = framing.get("pm") if framing else None
    if vm is None or pm is None:
        return "skipped: no matrices"
    w = framing.get("w")
    h = framing.get("h")
    try:
        inv = _hook("camera_from_matrices", camera_from_matrices)(
            vm, pm, int(w or s["width"]), int(h or s["height"]),
            sensor=s["sensor"], sensor_fit=s["sensor_fit"])
    except Exception as e:
        return "%s: %s" % (type(e).__name__, e)
    s["from"] = inv["from"]; s["look_at"] = inv["look_at"]
    if inv["lens"]:
        s["lens"] = inv["lens"]
    s["ortho"] = inv["ortho"]
    if inv["ortho_scale"]:
        s["ortho_scale"] = inv["ortho_scale"]
    s["shift_x"] = inv["shift_x"]; s["shift_y"] = inv["shift_y"]
    return "ok"
