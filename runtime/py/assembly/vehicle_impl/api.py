# -*- coding: utf-8 -*-
"""Split from vehicle.py; behavior preserved by the facade."""
from .common import *  # noqa: F401,F403
from .base import vehicle_base, vehicle_sections
from .loft import vehicle_loft
from .panels import vehicle_panels, vehicle_regions
from .fit import vehicle_fit

def vehicle_selftest():
    """自检：比例门该过/该挂 + 建壳 + 轮与壳**零互穿**（解析轮眉的硬承诺）+ 尺寸吻合。

    期望值按 1 单位 = 1 m 写死（车长 4300mm）；打开的文件若把 scale_length 设成 0.001，
    旧实现会报"size_mm 4.3 应 4300"这类正好差 1000 倍的量。自检自带口径，跑完复位。
    """
    with _KIT.scene_units(1.0):
        return _vehicle_selftest_body()


def _vehicle_selftest_body():
    """vehicle_selftest 的本体（场景单位已由调用方钉到 1 单位 = 1 m）。"""
    ev = {}
    try:
        sp = vehicle_spec(type="sports", length_mm=4300.0, width_mm=1850.0, height_mm=1250.0,
                          wheelbase_mm=2600.0, front_axle_from_front_mm=900.0, wheel_r_mm=340.0,
                          wheel_w_mm=245.0, track_mm=1580.0, hood_len_mm=1150.0, roof_len_mm=950.0)
        pk = json.loads(vehicle_package(spec=sp))
        ev["package"] = {"ok": pk.get("ok"), "failed": pk.get("failed")}
        bad = vehicle_spec(type="sports", wheel_r_mm=150.0)          # 轮太小 ⇒ WBR 挂
        ev["bad_wbr"] = json.loads(vehicle_package(spec=bad)).get("failed")
        r = json.loads(vehicle_base(spec=sp, name="__dsh_veh_selftest", stations=24, section_pts=14))
        ev["base"] = {k: r.get(k) for k in ("ok", "size_mm", "vertices", "polygons")}
        ev["wheels"] = len(r.get("wheels") or [])
        # 零互穿：车壳 vs 四个轮，用 audit_clearance（同一进程里若已注入该模块）
        aud = __import__("sys").modules.get("dsh_rt_kernel")
        api = getattr(aud, "dsh_clearance_api", None) if aud is not None else None
        if api is not None and r.get("wheel_objects"):
            cl = api("check", {"pairs": [{"id": "wheel_vs_shell", "a": [r["wheel_objects"][0]],
                                          "b": [r["object"]], "min_mm": 0.0}]})
            p0 = (cl.get("pairs") or [{}])[0]
            ev["clearance"] = {"gap_mm": p0.get("gap_mm"), "interpenetrating": p0.get("interpenetrating"),
                               "why": p0.get("why")}
        else:
            ev["clearance"] = "clearance 模块未注入（preload 里加 clearance 可一并验零互穿）"
        size = r.get("size_mm") or {}
        ok = (pk.get("ok") is True and ev["bad_wbr"] and "wheel_to_body_ratio" in ev["bad_wbr"]
              and r.get("ok") is True and abs((size.get("len") or 0) - 4300.0) < 60.0
              and len(r.get("wheels") or []) == 4)
        if isinstance(ev.get("clearance"), dict) and ev["clearance"].get("interpenetrating") is not None:
            ok = ok and ev["clearance"].get("interpenetrating") is False
        return _j({"ok": bool(ok), "evidence": ev})
    except Exception as e:
        return _j({"ok": False, "evidence": ev, "error": "%s: %s" % (type(e).__name__, str(e)[:220])})
    finally:
        for o in [x for x in bpy.data.objects if x.name.startswith("__dsh_veh_selftest")]:
            me = o.data if o.type == "MESH" else None
            bpy.data.objects.remove(o, do_unlink=True)
            if me is not None and me.users == 0:
                try:
                    bpy.data.meshes.remove(me, do_unlink=True)
                except Exception:
                    pass
        c = bpy.data.collections.get("__dsh_veh_selftest_marks")
        if c is not None:
            bpy.data.collections.remove(c)


def vehicle_help():
    return _j({
        "module": "vehicle.py", "version": VEHICLE_VERSION,
        "what": "车辆外壳：参考图/参数 → 纵向剖面 → 放样成壳（解析轮眉）→ 比例门 + 零互穿保证",
        "ops": ["vehicle_spec", "vehicle_package", "vehicle_sections", "vehicle_loft", "vehicle_panels", "vehicle_regions", "vehicle_fit", "vehicle_base", "vehicle_selftest", "vehicle_help"],
        "types": TYPES, "defaults": DEFAULTS,
        "protocol": ["① 先从参考图量：车长/车高/轴距/轮径（img_scan 的 bbox + row_profile，或直接给像素点）",
                     "② vehicle_package 过比例门（WBR / 轴距比 / 高长比 / 轮距比）—— 不过就别建壳",
                     "③ vehicle_base 建壳 + 轮（轮眉解析扣出 ⇒ 零互穿）",
                     "④ qc_render_views 正交侧视图 + img_diff 对参考图算 IoU，改剖面参数再跑"],
        "limits": ["超级椭圆截面是**体量级**外壳：贴参考图靠剖面参数与 IoU 迭代，不靠雕曲面",
                   "轮眉扣的是轮心圆柱（不含悬挂行程）；要留行程就把 arch_clear_mm 加大",
                   "没做 A 柱/玻璃分件与细节件（灯/格栅/后视镜）—— 那些用硬表面单独做再挂"],
    })


def vehicle_dispatch(op, args_json):
    args = {}
    if isinstance(args_json, str) and args_json.strip():
        try:
            args = json.loads(args_json)
        except Exception as e:
            return _j({"ok": False, "error": "args 不是合法 JSON: %s" % str(e)[:120]})
    kw = {}
    for k, v in (args or {}).items():
        if k == "args" and isinstance(v, dict):
            kw.update(v)
        else:
            kw[k] = v
    try:
        kw = _KIT.resolve_refs(kw)   # 单步调用也支持 "@工件"
    except KeyError as e:
        return _j({"ok": False, "error": "引用解析失败: %s" % str(e)[:160]})
    ops = {"spec": lambda **k: _j(vehicle_spec(**k)), "package": vehicle_package, "base": vehicle_base,
           "sections": vehicle_sections, "loft": vehicle_loft, "panels": vehicle_panels,
           "regions": vehicle_regions, "fit": vehicle_fit,
           "selftest": vehicle_selftest, "help": vehicle_help}
    fn = ops.get(str(op))
    if fn is None:
        return _j({"ok": False, "error": "unknown vehicle op", "op": op, "ops": sorted(ops)})
    try:
        return fn(**kw)
    except Exception as e:
        return _j({"ok": False, "error": "%s: %s" % (type(e).__name__, str(e)[:220]), "op": op})


_DshApi = _KIT.Api  # 共享内核（尾部注册行无需改）
import sys as _sys
_K = _sys.modules.get("dsh_rt_kernel")
if _K is not None:
    _K.dsh_vehicle_api = _DshApi({"version": VEHICLE_VERSION, "dispatch": vehicle_dispatch, "spec": vehicle_spec,
                                  "package": vehicle_package, "base": vehicle_base, "selftest": vehicle_selftest,
                                  "help": vehicle_help})


# ---- 端口 shell_ops：geometry 的 5 个 shape_* 壳层只认这个端口，不认 vehicle 的私有 API 名 ----
# 背景（shell_ops 端口）：shapegen 的 shape_sections/loft/fit/regions/panels 实现其实在这里，但它是"逐列/逐行
# 量轮廓、按站表放样、折线族拟合、按区间分块、按缝分件"，与"车"无关；消费方按 **API 名**取实现
# ⇒ geometry → assembly 成了隐藏在字符串里的跨域依赖。倒置后：本文件登记端口，geometry 只 call_port。
# payload = {"op": "sections|loft|fit|regions|panels", "args": {…该 op 的参数…}}；
# 实现走 vehicle_dispatch（与旧 API 同一条路：参数白名单 + @工件 解析），回执是 JSON 文本，
# 由 call_port 解析成对象。注册时机与 K.dsh_vehicle_api 相同：加载 vehicle 就提供。
SHELL_PORT_OPS = ("sections", "loft", "fit", "regions", "panels")


def _port_payload(payload):
    """端口 payload 归一：dict / JSON 文本 → dict；其他形状返回 None（由调用方 fail-closed）。"""
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except Exception:
            return None
    return payload if isinstance(payload, dict) else None


def _port_shell(payload):
    """端口 shell_ops：只接受 5 个壳层子 op，其余一律拒（端口面不扩散到 vehicle 的全部 op）。"""
    body = _port_payload(payload)
    if body is None:
        return _j({"ok": False, "port": "shell_ops",
                   "error": "shell_ops 的 payload 必须是对象或 JSON 文本 {op, args}"})
    op = str(body.get("op") or "")
    if op not in SHELL_PORT_OPS:
        return _j({"ok": False, "port": "shell_ops", "op": op, "ops": list(SHELL_PORT_OPS),
                   "error": "shell_ops 只提供 %s" % ", ".join(SHELL_PORT_OPS)})
    args = body.get("args")
    if args is None:
        args = {}
    args = _port_payload(args)      # dict 原样；JSON 文本解析；其他形状 = None
    if args is None:
        return _j({"ok": False, "port": "shell_ops", "op": op,
                   "error": "shell_ops 的 args 必须是对象或 JSON 文本（拿到 %s）"
                            % type(body.get("args")).__name__})
    # 归一成 JSON 文本再交给 dispatch：dispatch 只从字符串取参数，直接塞 dict 会被**静默当成空参数**。
    # 用 kit 的 _j（ensure_ascii=False + default=str）而不是 json.dumps：与旧 API 路径 Api.__call__
    # 的序列化口径一致（中文不转义、非 JSON 类型退化为 str），端口不是一条"更严格"的新路。
    return vehicle_dispatch(op, _j(args))


_KIT.register_port("shell_ops", _port_shell, VEHICLE_VERSION)