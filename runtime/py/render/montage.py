# -*- coding: utf-8 -*-
"""DSH 图像拼图（v0.8.10）—— N 张图 → 1 张接触表 + 每格指标表。

为什么有它（外部反馈 92/93）：ref-scout 自己写了 montage.py，**6 次调用覆盖 66 张图，省下约 51 次单图调用**；
但拼图**不省 token**（像素总量不变），省的是调用次数与注意力 —— 而真正决定"看不看得清"的是**面积**：
供应商会在视觉编码前把图压到自己的预算（约 1300×1300 ≈1.6M 像素那一档）。只按"总宽 ≤1700"收敛不够：
12 格 tile=420 = 2.22M、16 格 = 3.32M，被压 0.85×/0.69× 后每格只剩 356/292 px。
所以布局按 `budget.fit_layout` 收敛：tile 省略时先在预算内**长大**（4 格 2×2 约 630 px，
比只占三列的 420 px 多 50% 线性分辨率），放不下才缩 tile、再不行拆 parts，回执如实报 `budget`。

API 挂 K.dsh_montage_api；qc_render_views 的 args.sheet=N 会自动调用它。

    montage(paths, cols=None, tile=None, out=None, labels=None, grid=None, scale_m=None,
            max_px=None, split=True)
      → {"ok":true, "path":…, "paths":[…], "size":[w,h], "cols":…, "rows":…, "tile":…,
         "tiles":[{index,label,path,size,bytes,md5,coverage,bbox,mean}],
         "parts":[…], "budget":{px,max_px,max_edge,fits,scale,effective_tile,parts,auto_grow,reason}}

自带：网格线、每格编号（3×5 点阵字）、可选标尺（scale_m=每格宽度代表的米数）与每格指标表。
"""
import bpy
import hashlib
import importlib.util
import json
import os
import struct
import zlib

import numpy as np

MONTAGE_VERSION = 2
DEFAULT_TILE = 420
MAX_WIDTH = 1700          # 列数收敛上限（比它更宽更容易被二次缩放；面积判据见 budget）

# 3×5 点阵字（数字 + 大写字母 + 常用符号）—— 不依赖 PIL/字体文件
FONT = {
    "0": ["111", "101", "101", "101", "111"], "1": ["010", "110", "010", "010", "111"],
    "2": ["111", "001", "111", "100", "111"], "3": ["111", "001", "111", "001", "111"],
    "4": ["101", "101", "111", "001", "001"], "5": ["111", "100", "111", "001", "111"],
    "6": ["111", "100", "111", "101", "111"], "7": ["111", "001", "010", "010", "010"],
    "8": ["111", "101", "111", "101", "111"], "9": ["111", "101", "111", "001", "111"],
    "A": ["111", "101", "111", "101", "101"], "B": ["110", "101", "110", "101", "110"],
    "C": ["111", "100", "100", "100", "111"], "D": ["110", "101", "101", "101", "110"],
    "E": ["111", "100", "111", "100", "111"], "F": ["111", "100", "111", "100", "100"],
    "G": ["111", "100", "101", "101", "111"], "H": ["101", "101", "111", "101", "101"],
    "I": ["111", "010", "010", "010", "111"], "J": ["001", "001", "001", "101", "111"],
    "K": ["101", "101", "110", "101", "101"], "L": ["100", "100", "100", "100", "111"],
    "M": ["101", "111", "111", "101", "101"], "N": ["110", "101", "101", "101", "101"],
    "O": ["111", "101", "101", "101", "111"], "P": ["111", "101", "111", "100", "100"],
    "Q": ["111", "101", "101", "111", "001"], "R": ["111", "101", "111", "110", "101"],
    "S": ["111", "100", "111", "001", "111"], "T": ["111", "010", "010", "010", "010"],
    "U": ["101", "101", "101", "101", "111"], "V": ["101", "101", "101", "101", "010"],
    "W": ["101", "101", "111", "111", "101"], "X": ["101", "101", "010", "101", "101"],
    "Y": ["101", "101", "010", "010", "010"], "Z": ["111", "001", "010", "100", "111"],
    "-": ["000", "000", "111", "000", "000"], "_": ["000", "000", "000", "000", "111"],
    ".": ["000", "000", "000", "000", "010"], "/": ["001", "001", "010", "100", "100"],
    ":": ["000", "010", "000", "010", "000"], " ": ["000", "000", "000", "000", "000"],
}


from dsh_kernel_boot import kernel_or_none, require_kit
_KIT = require_kit("montage")


_j = _KIT.j  # 共享内核（原自带实现已删）
_kernel = kernel_or_none

_BUDGET = None


def _budget():
    """加载同目录 montage_impl/budget.py（纯算术，不 import bpy）。

    按**文件路径**加载而不是按包名：Blender 里模块是 exec 注入的，单测里是 direct import，
    两种方式都不保证包名存在；`__file__` 两种都可靠（qc.py 的 _ROOT 同理）。
    缺文件直接抛错 —— 拼图不允许在没有预算口径的情况下出图。
    """
    global _BUDGET
    if _BUDGET is None:
        p = os.path.join(os.path.dirname(os.path.abspath(__file__)), "montage_impl", "budget.py")
        spec = importlib.util.spec_from_file_location("dsh_render_budget", p)
        if spec is None or spec.loader is None:
            raise RuntimeError("图像预算模块缺失：%s" % p)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _BUDGET = mod
    return _BUDGET


def _win(path):
    K = _kernel()
    if K is not None and hasattr(K, "win_path"):
        try:
            return K.win_path(path)
        except Exception:
            pass
    s = str(path)
    if s.startswith("/mnt/") and len(s) > 6:
        return s[5].upper() + ":" + chr(92) + s[7:].replace("/", chr(92))
    return s


def _md5(path):
    h = hashlib.md5()
    try:
        with open(path, "rb") as f:
            for c in iter(lambda: f.read(1 << 16), b""):
                h.update(c)
        return h.hexdigest()
    except Exception:
        return None


# ---------------------------------------------------------------- 读写

def _load_rgba(path):
    """PNG/JPEG/… → (h,w,4) float 数组（上→下），失败抛异常。"""
    p = _win(path)
    img = bpy.data.images.load(p, check_existing=False)
    try:
        w, h = int(img.size[0]), int(img.size[1])
        if w <= 0 or h <= 0:
            raise RuntimeError("读图失败或格式不支持（Blender 会静默给 0×0）：%s" % p)
        buf = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(buf)
    finally:
        bpy.data.images.remove(img)
    return buf.reshape(h, w, 4)[::-1].copy()


def _write_png_rgb(path, rgb_u8):
    h, w = rgb_u8.shape[0], rgb_u8.shape[1]
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw += rgb_u8[y].tobytes()

    def chunk(t, body):
        return struct.pack(">I", len(body)) + t + body + struct.pack(">I", zlib.crc32(t + body) & 0xFFFFFFFF)

    png = (bytes([137, 80, 78, 71, 13, 10, 26, 10])
           + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(bytes(raw), 6))
           + chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(png)
    return len(png)


def _resize_nn(rgba, tw, th):
    h, w = rgba.shape[0], rgba.shape[1]
    yi = np.clip((np.arange(th) * (h / float(th))).astype(np.int32), 0, h - 1)
    xi = np.clip((np.arange(tw) * (w / float(tw))).astype(np.int32), 0, w - 1)
    return rgba[yi][:, xi]


def _draw_text(canvas, text, x, y, scale=2, color=(255, 255, 255)):
    """3×5 点阵字（scale 倍放大）。越界自动裁剪。"""
    H, W = canvas.shape[0], canvas.shape[1]
    cx = x
    for ch in str(text).upper():
        g = FONT.get(ch, FONT[" "])
        for ry in range(5):
            for rx in range(3):
                if g[ry][rx] == "1":
                    y0 = y + ry * scale
                    x0 = cx + rx * scale
                    if 0 <= y0 < H - scale and 0 <= x0 < W - scale:
                        canvas[y0:y0 + scale, x0:x0 + scale] = color
        cx += 4 * scale


# ---------------------------------------------------------------- 单张接触表

def _draw_sheet(paths, tile, cols, labels, grid, scale_m, out_path, index_base=0, label_base=0):
    """画一张接触表并落盘 → (回执片段, 字节数)。"""
    n = len(paths)
    rows = int((n + cols - 1) // cols)
    pad = 6
    W = cols * tile + (cols + 1) * pad
    H = rows * tile + (rows + 1) * pad + 22      # 底部留给标尺/图注
    canvas = np.zeros((H, W, 3), dtype=np.uint8)
    canvas[:, :] = (22, 24, 28)

    tiles = []
    for i, p in enumerate(paths):
        r = int(i // cols)
        c = int(i % cols)
        x0 = pad + c * (tile + pad)
        y0 = pad + r * (tile + pad)
        cell = canvas[y0:y0 + tile, x0:x0 + tile]
        cell[:, :] = (12, 13, 16)
        item = {"index": index_base + i,
                "label": (labels[label_base + i] if isinstance(labels, (list, tuple)) and label_base + i < len(labels) else os.path.basename(p)),
                "path": _win(p), "bytes": (os.path.getsize(_win(p)) if os.path.isfile(_win(p)) else None),
                "md5": _md5(_win(p))}
        try:
            rgba = _load_rgba(p)
            h, w = rgba.shape[0], rgba.shape[1]
            sc = min(tile / float(w), tile / float(h))
            tw, th = max(1, int(w * sc)), max(1, int(h * sc))
            small = _resize_nn(rgba, tw, th)
            a = np.clip(small[:, :, 3:4], 0.0, 1.0)
            rgb = np.clip(small[:, :, :3], 0.0, 1.0) * a + (1.0 - a) * 0.06   # 透明底 → 深灰
            u8 = (rgb * 255.0 + 0.5).astype(np.uint8)
            ox, oy = (tile - tw) // 2, (tile - th) // 2
            cell[oy:oy + th, ox:ox + tw] = u8
            cover = float((a > 0.02).mean())
            lum = float((0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]).mean())
            ys, xs = np.nonzero((a > 0.02)[:, :, 0]) if a.ndim == 3 else (np.array([]), np.array([]))
            bbox = ([int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())] if len(xs) else None)
            item.update({"size": [w, h], "tile_px": [tw, th], "coverage": round(cover, 4),
                         "mean": round(lum, 4), "bbox": bbox, "ok": True})
            _draw_text(canvas, str(index_base + i + 1), x0 + 4, y0 + 4, 2, (240, 200, 90))
        except Exception as e:
            item.update({"ok": False, "error": "%s: %s" % (type(e).__name__, str(e)[:120])})
            _draw_text(canvas, "ERR", x0 + 4, y0 + 4, 2, (240, 90, 90))
        # 网格线（格线 + 可选坐标网格）
        canvas[y0:y0 + tile, x0:x0 + 2] = (70, 74, 80)
        canvas[y0:y0 + 2, x0:x0 + tile] = (70, 74, 80)
        try:
            gv = int(grid or 0)
        except Exception:
            gv = 0
        if gv >= 2:
            for k in range(1, gv):
                gx = x0 + int(tile * k / float(gv))
                gy = y0 + int(tile * k / float(gv))
                canvas[y0 + 2:y0 + tile - 2, gx:gx + 1] = (52, 56, 62)
                canvas[gy:gy + 1, x0 + 2:x0 + tile - 2] = (52, 56, 62)
        tiles.append(item)

    # 底部标尺（scale_m = 每格宽度代表的米数 → 画 1/5 格宽的比例尺）
    legend = "n=%d cols=%d tile=%d" % (n, cols, tile)
    if scale_m:
        try:
            sm = float(scale_m)
            bar_px = int(tile / 5)
            bx, by = W - pad - bar_px - 2, H - 12          # 右端，避免与左侧图注重叠
            canvas[by:by + 3, bx:bx + bar_px] = (230, 230, 230)
            for tx in (bx, bx + bar_px // 2, bx + bar_px - 2):
                canvas[by - 5:by, tx:tx + 2] = (230, 230, 230)
            legend = "%s | bar = 1/5 tile = %.3f m (grid=%s)" % (legend, sm / 5.0, grid)
        except Exception:
            pass
    _draw_text(canvas, legend, pad + 8, H - 12, 2, (200, 205, 210))

    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    nbytes = _write_png_rgb(out_path, canvas)
    return ({"path": out_path, "bytes": int(nbytes), "size": [W, H], "cols": cols, "rows": rows,
             "tile": tile, "count": n, "tiles": tiles}, int(nbytes))


# ---------------------------------------------------------------- 主入口

def montage(paths, cols=None, tile=None, out=None, labels=None, grid=None, scale_m=None,
            max_px=None, split=True):
    """拼图 + **面积闸**：默认把 tile 长到预算上限（用满预算），超了先缩、再拆 parts。

    tile=None ⇒ **auto**：按面积/长边闸把每格长到最大（受源图分辨率约束，不放大源图）。
    tile=420 之类的显式值 ⇒ 尊重调用方（仍会在超预算时缩、必要时拆）。
    """
    if isinstance(paths, str):
        paths = [p for p in paths.replace(",", chr(10)).split(chr(10)) if p.strip()]
    paths = [str(p) for p in (paths or []) if str(p).strip()]
    if not paths:
        return {"ok": False, "error": "没有输入图片"}
    n = len(paths)
    b = _budget()
    auto_grow = tile is None
    tile = max(48, min(2048, int(tile or DEFAULT_TILE)))
    source_edge = _source_edge(paths)
    fit = b.fit_layout(n, tile, cols, max_px=max_px, min_tile=b.MIN_TILE,
                       source_edge=source_edge, grow=auto_grow)
    if fit.get("reason") == "unsatisfiable":
        return {"ok": False, "error": "budget_unsatisfiable",
                "px": fit.get("px"), "max_px": fit.get("max_px"), "min_tile": b.MIN_TILE,
                "hint": "预算小到单格都放不下：调大 image.maxPixels（DSH_BLENDER_IMAGE_MAX_PX）或减少格子数"}
    per = max(1, int(fit["per_part"])) if split else n
    out_path = _win(out or os.path.join(os.path.expanduser("~"), "dsh_montage.png"))
    stem, ext = os.path.splitext(out_path)
    sheets, tiles, offset, total = [], [], 0, 0
    for k in range(0, n, per):
        chunk = paths[k:k + per]
        sub = b.fit_layout(len(chunk), tile, cols, max_px=max_px, min_tile=b.MIN_TILE,
                           source_edge=source_edge, grow=auto_grow)
        p = out_path if per >= n else "%s.part%d%s" % (stem, k // per + 1, ext or ".png")
        rec, nbytes = _draw_sheet(chunk, sub["tile"], sub["cols"], labels, grid, scale_m, p, offset, k)
        total += nbytes
        tiles.extend(rec["tiles"])
        sheets.append({"path": p, "size": rec["size"], "count": len(chunk), "bytes": rec["bytes"],
                       "tile": rec["tile"], "cols": rec["cols"]})
        offset += len(chunk)
    worst = max(sheets, key=lambda s: s["size"][0] * s["size"][1])
    bud = b.assess(worst["size"][0], worst["size"][1], max_px=max_px)
    bud.update({"parts": len(sheets), "requested_tile": tile, "auto_grow": auto_grow,
                "source_edge": source_edge,
                "effective_tile": int(round(sheets[0]["tile"] * bud["scale"])),
                "all_fit": all(s["size"][0] * s["size"][1] <= bud["max_px"] for s in sheets),
                "reason": fit.get("reason")})
    return {"ok": True, "path": sheets[0]["path"], "paths": [s["path"] for s in sheets],
            "bytes": int(total), "size": sheets[0]["size"], "cols": fit["cols"], "rows": fit["rows"],
            "tile": sheets[0]["tile"], "count": n, "tiles": tiles, "parts": sheets,
            "budget": bud,
            "note": "判据是**面积**（budget.max_px）与**长边**（max_edge），不是总宽："
                    "默认 auto 先把每格长到预算上限（不放大源图），超了才缩、再不行拆 parts；"
                    "拼图省调用次数，不省 token（像素总量不变）"}


def montage_help():
    return _j({"version": MONTAGE_VERSION,
               "entry": "K.dsh_montage_api['montage'](paths, cols, tile=None, out, labels, grid, scale_m, max_px, split)",
               "returns": "{ok,path,paths,size,cols,rows,tile,tiles,parts,budget}",
               "budget": "budget{px,max_px,max_edge,fits,scale,effective_edge,effective_tile,parts,auto_grow,source_edge,reason} —— "
                         "面积闸按供应商像素预算收敛；默认 max_px 取 image.maxPixels（DSH_BLENDER_IMAGE_MAX_PX）",
               "sweet_spot": "tile 省略 = auto：4 格长到 ~630（2×2 = 1.66M）、6 格 ~425、12–16 格被长边闸压到 ~310–320；"
                             "显式给 tile 就按它出图（超预算才缩/拆）"})


def _png_size(path):
    """只读 PNG 头拿 (w,h)；非 PNG 返回 None（不回落到 bpy 读图，别为布局把图全解码一遍）。"""
    try:
        with open(path, "rb") as f:
            head = f.read(26)
        if len(head) < 24 or head[:8] != bytes([137, 80, 78, 71, 13, 10, 26, 10]):
            return None
        w, h = struct.unpack(">II", head[16:24])
        return (int(w), int(h)) if w > 0 and h > 0 else None
    except Exception:
        return None


def _source_edge(paths):
    """源图长边的**中位数**：拼图 tile 超过它就只是把像素拉大（放大≠细节）。

    为什么取中位而不是最小值：一张 320 px 的缩略图混进 5 张 1024 px 的机位里时，
    取 min 会把整张拼图压到 320（5 张好图陪着受罚）；中位数只让那一格被放大，
    其余格照常用满预算。回执里 budget.source_edge 会把这个上限写出来，不藏。
    """
    edges = sorted(max(s) for s in (_png_size(p) for p in paths) if s)
    if not edges:
        return None
    return edges[len(edges) // 2]


_K = kernel_or_none()
def montage_selftest():
    # 拼图自检：两张 8x8 纯色 PNG -> 拼成 2 列 -> 检查产物落盘

    def _d(x):
        return json.loads(x) if isinstance(x, str) else x

    import bpy
    import os
    import tempfile
    ev = {}
    d = tempfile.mkdtemp(prefix="dsh_montage_")
    ps = []
    try:
        for i, col in enumerate(((1.0, 0.0, 0.0, 1.0), (0.0, 1.0, 0.0, 1.0))):
            img = bpy.data.images.new("__dsh_mt_%d" % i, width=8, height=8, alpha=True)
            img.pixels[:] = list(col) * 64
            p = os.path.join(d, "t%d.png" % i)
            img.filepath_raw = p
            img.file_format = "PNG"
            img.save()
            bpy.data.images.remove(img)
            ps.append(p)
        ev["inputs_written"] = all(os.path.exists(p) for p in ps)
        out = os.path.join(d, "montage.png")
        r = _d(montage(paths=ps, cols=2, out=out))
        ev["montage_ok"] = isinstance(r, dict) and r.get("ok") is not False
        ev["budget_reported"] = isinstance(r, dict) and isinstance(r.get("budget"), dict)
        ev["output_written"] = os.path.exists(out)
        return _j({"ok": all(x is True for x in ev.values()), "evidence": ev, "dir": d})
    except Exception as e:
        return _j({"ok": False, "evidence": ev, "error": "%s: %s" % (type(e).__name__, str(e)[:200])})



if _K is not None:
    _K.dsh_montage_api = _KIT.Api({
        "dispatch": _KIT.wrap_dispatch(None, {"selftest": montage_selftest}),"version": MONTAGE_VERSION, "montage": montage, "help": montage_help,
        "selftest": montage_selftest})
