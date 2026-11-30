# -*- coding: utf-8 -*-
"""mode="inspection" —— 中性灰背景 + 单侧硬阴影 + 双机位（正面 3/4 / 侧面）。

为什么有这个模式（坑六：白对白看不见形体）：QC 图默认是透明/白底 + 三点光。白色白模
铺在白底上只剩一圈轮廓线 —— 翻边、缝隙、悬空、前后层叠在灰度上没有任何余量，判读全靠
"看着像"。出图正常、文件名正常、ok:true，但**形体在图上不可判**：这与本项目"234 张假证据"
是同一类静默失败。把装置做成默认参数（而不是写在提示词里的纪律），坑才不会再踩。

装置（全部是常量 + 纯函数，便于无 bpy 单测；真正写进 Blender 的部分在 rig.py）：

  背景  18% 中性灰：linear 0.18 ≈ sRGB 118 ≈ #767676 —— 摄影 18% 灰卡。
        比白模亮部（≈189）暗、比暗部（≈56）亮，剪影两侧都有余量，"白对白"不再发生。
        世界节点是**双层**的：相机射线看到 0.18（可见灰底），其它射线只看到 0.05（弱环境光）。
        为什么必须拆开：若整张世界都是 0.18，环境光会把暗面抬到 ≈0.14（sRGB ≈105），
        与背景 118 只差 13 级 —— 背景反而吃掉了剪影，且"硬阴影"被环境光洗软（对比只有 2.8:1）。

  灯光  一盏 SUN，**世界坐标固定**（不跟相机转）：az=-135°, el=45°, energy=4.0 W/m², angle=0.5°。
        · 单侧：只有一盏，暗面没有任何补光；明暗交界线正落在正/侧面的转折棱上 → 形体可读；
        · 硬阴影：太阳张角 0.5°（Blender 默认 0.526° 仍带一点过渡）→ 阴影边缘几乎无渐变；
          判"是不是硬阴影"看边缘，不看亮度，环境光不影响这条判据；
        · 固定世界方向：两机位共用同一盏灯，阴影方向在两张图里一致，才能横向比较；
          若像三点光那样 _aim_rig 跟着相机方位角转，同一处缝隙在两张图上明暗相反，没法对读。
        · energy 4.0：亮面 radiance ≈ albedo/π·E·cosθ = 0.8/π·4·0.5 ≈ 0.51 → sRGB ≈189；
          暗面 ≈ albedo·0.05 = 0.04 → sRGB ≈56；背景 118 —— 三个值彼此 ≥50 级差。

  机位  ① insp_front34：正面 3/4（az=-45°, el=20°, 85mm）—— 体积、左右对称、正侧面转折棱；
        ② insp_side   ：侧面（az=0°, el=10°, 85mm）—— 厚度、前后层叠、浮空与剪影。
        85mm 长焦压缩透视：形体尺寸判读不被"近大远小"污染；两台都用**透视**而不是正交 ——
        正交会把前后层叠压平，"浮空/穿插"在正交图上反而更难判（这是本项目的实测口径）。

  产物  <outdir>/<tag>_<view>.png（沿用既有 naming 规则；jsonl 每行带 mode + purpose）。

纪律：inspection 的机位与灯是**装置**，不是可调参数。views / parts_* / lights /
lights_mode / film_transparent=true 在这一模式下会被静默忽略 —— 那正是本模式要消灭的
失败类型，所以一律报 invalid_params（见 inspection_conflicts），由调用方显式换 mode。
"""

INSPECTION_MODE = "inspection"
#: mode 的三个合法值（非法值报 invalid_params 时必须原样列出这三个）
QC_RENDER_MODES = ("views", "parts_color", INSPECTION_MODE)

# 只认**拼写**容错（大小写/下划线/连字符/空格），不做语义联想；未命中 → invalid_params。
MODE_ALIASES = {
    "": "views",
    "view": "views",
    "views": "views",
    "parts": "parts_color",
    "part": "parts_color",
    "partscolor": "parts_color",
    "parts_color": "parts_color",
    "parts_color_views": "parts_color",
    "inspection": INSPECTION_MODE,
    "inspect": INSPECTION_MODE,
    "insp": INSPECTION_MODE,
}

# 背景：18% 灰卡。linear 0.18 是场景内的辐亮度，sRGB 118 是 Standard 变换后的像素值。
INSPECTION_BG_LINEAR = 0.18
INSPECTION_BG_SRGB = (118, 118, 118)
# 环境光：只给暗面留一点（不给就是纯黑剪影，翻边/倒角全丢；给多了就把硬阴影洗软）。
INSPECTION_AMBIENT_LINEAR = 0.05

# 单盏太阳（世界坐标，不跟相机）。角度单位是度，energy 是 W/m²（SUN 的 Strength）。
INSPECTION_SUN = {
    "count": 1,
    "type": "SUN",
    "world_az_deg": -135.0,
    "el_deg": 45.0,
    "energy_w_m2": 4.0,
    "angle_deg": 0.5,
    "follows_camera": False,
    "hides_scene_lights": True,
    "aim": "SUN 的 rotation=(-from_dir).to_track_quat('-Z','Y')，"
           "from_dir=(cos el·cos az, cos el·sin az, sin el)（世界坐标，与相机无关）",
    "why": "单侧硬阴影：只有这一盏灯，暗面没有补光，明暗交界线落在正/侧面的转折棱上；"
           "世界坐标固定（不跟相机转）→ 两机位阴影方向一致，同一处缝隙在两张图上可对读；"
           "angle=0.5° 边缘几乎无过渡；energy=4.0 让亮面≈sRGB 189 / 暗面≈56，与背景 118 各差 ≥50 级",
}

INSPECTION_VIEWS = (
    {"name": "insp_front34", "label": "正面 3/4",
     "az": -45.0, "el": 20.0, "lens": 85.0, "ortho": False,
     "purpose": "正面 3/4：体积与左右对称；正/侧面转折棱上的缝隙、翻边、干涉"},
    {"name": "insp_side", "label": "侧面（+X）",
     "az": 0.0, "el": 10.0, "lens": 85.0, "ortho": False,
     "purpose": "侧面：厚度与前后层叠；浮空与剪影（暗侧，靠背景灰度读轮廓）"},
)

#: inspection 下**无效**的既有参数（逐键给出为什么）。命中的一律 invalid_params，不静默忽略。
INSPECTION_CONFLICT_KEYS = {
    # parts_color 家族
    "parts_color": 'parts_color=true 等价于 mode="parts_color"（逐部件配色），与灰底/单灯是两套装置',
    "parts_group_by": "逐部件配色的分组口径（inspection 不改材质）",
    "parts_flat": "逐部件配色的纯色口径（inspection 不改材质）",
    "parts_palette": "逐部件配色的调色板（inspection 不改材质）",
    "parts_legend": "逐部件配色的图例文件（inspection 不写图例）",
    # 视角目录家族
    "views": "inspection 自带固定双机位（正面 3/4 + 侧面）；要自定义角度请用 mode=\"views\"",
    "catalog_ortho": "视角目录投影只对具名视角生效（inspection 的机位是写死的）",
    "view_order": "视角排序只对具名视角生效（inspection 的机位顺序固定）",
    "strict_views": "未知名视角纪律只对具名视角生效（inspection 不接受视角名）",
    # 灯光家族
    "lights": "inspection 只用一盏世界固定的 SUN；要自定义灯组请用 mode=\"views\"",
    "lights_mode": "inspection 总是临时屏蔽场景灯（等价 only），不接受 add/off",
    # 背景
    "film_transparent": "灰底是这一模式的一半；film_transparent=true 会把背景渲成 alpha（灰底消失）",
}


def _norm_mode(raw):
    return str(raw).strip().lower().replace(" ", "").replace("-", "_") if raw is not None else ""


def parse_render_mode(args):
    """args → {"ok", "mode", "mode_requested", "mode_explicit", "alias_used"} 或 invalid_params 体。

    旧行为（v0.9.1 及以前）：不认识的 mode 字符串**静默当成 views** 渲一批图，回执里
    mode 字段照抄那个错字符串 —— 调用方看不出来自己给错了。现在一律 invalid_params，
    并把三个合法值原样列出来（requirement：非法 mode 必须报出全集，而不是只报第一个）。
    """
    a = args if isinstance(args, dict) else {}
    raw = a.get("mode")
    explicit = raw is not None and str(raw).strip() != ""
    if not explicit:
        raw = "parts_color" if a.get("parts_color") else "views"
    key = _norm_mode(raw)
    canon = MODE_ALIASES.get(key)
    if canon is None:
        return {"ok": False, "code": "invalid_params", "mode_requested": str(raw),
                "valid_modes": list(QC_RENDER_MODES),
                "error": "invalid_params: mode=%r 不在合法值内；合法值只有 %s"
                         % (str(raw), " | ".join(QC_RENDER_MODES)),
                "hint": "省略 mode = \"views\"（默认）；逐部件配色用 \"parts_color\"（或 parts_color=true）；"
                        "白模形体判读用 \"inspection\"（中性灰底 + 单侧硬阴影 + 正/侧双机位）"}
    return {"ok": True, "mode": canon, "mode_requested": str(raw), "mode_explicit": bool(explicit),
            "alias_used": bool(key != _norm_mode(canon))}


def _param_present(a, key):
    """键在 args 里且**真的传了值**（None / False / "" / 空容器都算没传）。"""
    if key not in a:
        return False
    v = a[key]
    if v is None or v is False:
        return False
    if isinstance(v, (int, float)) and not isinstance(v, bool) and float(v) == 0.0:
        return False          # JSON 里的 0 等价于 false（film_transparent=0 / parts_color=0）
    if isinstance(v, str) and not v.strip():
        return False
    if isinstance(v, (list, tuple, dict)) and len(v) == 0:
        return False
    return True


def inspection_conflicts(args):
    """inspection 下无效的既有参数 → [{"key","value","why"}, ...]（空列表 = 没冲突）。

    requirement：这些参数在 inspection 下无效时必须**报错**而不是静默忽略 —— 静默忽略
    正是坑六能活下来的原因（参数传了、图出了、装置没生效，谁都不知道）。
    """
    a = args if isinstance(args, dict) else {}
    out = []
    for key in INSPECTION_CONFLICT_KEYS:
        if not _param_present(a, key):
            continue
        out.append({"key": key, "value": a.get(key), "why": INSPECTION_CONFLICT_KEYS[key]})
    return out


def inspection_view_specs():
    """两台机位的渲染 spec（每次返回新的可变 dict —— _qv_vlist 会往里面塞 res）。"""
    specs = []
    for spec in INSPECTION_VIEWS:
        s = dict(spec)
        s["_source"] = INSPECTION_MODE
        specs.append(s)
    return specs


def inspection_plan():
    """装置参数（纯数据）：写进回执的 inspection 块，也是单测的断言对象 —— 不碰 bpy。"""
    return {
        "mode": INSPECTION_MODE,
        "background": {
            "space": "world",
            "srgb": list(INSPECTION_BG_SRGB),
            "srgb_hex": "#%02X%02X%02X" % INSPECTION_BG_SRGB,
            "linear": INSPECTION_BG_LINEAR,
            "ambient_linear": INSPECTION_AMBIENT_LINEAR,
            "film_transparent": False,
            "label": "18% 中性灰（灰卡）",
            "why": "白底 + 白模只剩轮廓线；灰底让亮部（≈189）与暗部（≈56）两侧都与背景（118）"
                   "拉开 ≥50 级差。相机射线看 0.18、照明只给 0.05：整张世界都用 0.18 的话环境光"
                   "会把暗面抬到 ≈105，背景反而吃掉剪影，硬阴影也被洗软",
        },
        "lights": dict(INSPECTION_SUN),
        "cameras": [dict(spec) for spec in INSPECTION_VIEWS],
        "views": [str(spec["name"]) for spec in INSPECTION_VIEWS],
        "naming": "<outdir>/<tag>_<view>.png",
        "jsonl_fields": ["mode", "view", "purpose", "path", "hash"],
        "note": "机位/灯/背景是装置而非参数：views / parts_* / lights / lights_mode / "
                "film_transparent=true 在这模式下报 invalid_params",
    }
