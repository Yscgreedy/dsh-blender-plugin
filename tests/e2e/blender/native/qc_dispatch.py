# -*- coding: utf-8 -*-
"""Native E2E: qc_compare_auto / qc_align_iou are really dispatchable.

The catalog has advertised both ops for a long time, but dsh_qc_api had no
literal dispatch key for them, so the plan route answered "unknown qc op".
This case drives the real K.dsh_qc_api["dispatch"] path with synthetic PNGs.
"""
from __future__ import annotations

import json
import struct
import zlib

import numpy as np


def _write_rgb_png(path, rgb):
    """Write a color-type-2 PNG from an HxWx3 uint8 array (Blender-safe)."""
    h, w = rgb.shape[:2]
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw += rgb[y].astype(np.uint8).tobytes()

    def chunk(tag, body):
        return struct.pack(">I", len(body)) + tag + body + struct.pack(
            ">I", zlib.crc32(tag + body) & 0xFFFFFFFF
        )

    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(bytes(raw), 6))
        + chunk(b"IEND", b"")
    )
    path.write_bytes(png)
    return str(path)


def _block_image(path, width=48, height=48, x0=32, y0=32):
    """White 128x128 canvas with one black block; x0/y0 can park it at the origin."""
    img = np.full((128, 128, 3), 255, dtype=np.uint8)
    img[y0:min(128, y0 + height), x0:min(128, x0 + width)] = 0
    return _write_rgb_png(path, img)


def test_qc_drift_ops_are_dispatchable(ctx):
    qc = ctx.api("qc")
    ref = _block_image(ctx.test_dir / "qc_ref.png")
    same = _block_image(ctx.test_dir / "qc_same.png")
    narrow = _block_image(ctx.test_dir / "qc_narrow.png", width=24)

    cmp_args = {"ref_path": ref, "render_path": same, "label": "dispatch", "search": False}
    cmp_res = ctx.parse(qc["dispatch"]("compare_auto", json.dumps(cmp_args)))
    ctx.check("compare_auto dispatches", isinstance(cmp_res, dict) and cmp_res.get("ok") is True, cmp_res)
    ctx.check("compare_auto returns iou", isinstance(cmp_res, dict) and cmp_res.get("iou") is not None, cmp_res)
    cmp_text = json.dumps(cmp_res, ensure_ascii=False)
    ctx.check("compare_auto is not unknown qc op", "unknown qc op" not in cmp_text, cmp_text[:400])

    same_res = ctx.parse(qc["dispatch"]("align_iou", json.dumps({"ref_path": ref, "render_path": same})))
    ctx.check("align_iou dispatches", isinstance(same_res, dict) and same_res.get("ok") is True, same_res)
    same_iou = float(same_res.get("iou", 0.0)) if isinstance(same_res, dict) else 0.0
    ctx.check("align_iou same image ~= 1", same_iou > 0.98, same_iou)

    # bbox alignment deliberately cancels translation, so the negative case is a
    # shape change (same height, half width): IoU must drop clearly below 1.
    narrow_res = ctx.parse(qc["dispatch"]("align_iou", json.dumps({"ref_path": ref, "render_path": narrow})))
    ctx.check("align_iou narrower image lower", isinstance(narrow_res, dict) and float(narrow_res.get("iou", 1.0)) < 0.9, narrow_res)


def test_img_diff_failed_iou_points_to_native_crop(ctx):
    img = ctx.api("img")
    size = 640
    a = np.full((size, size, 3), 255, dtype=np.uint8)
    b = a.copy()
    a[300:380, 350:430] = 0
    b[100:180, 80:120] = 0
    pa = _write_rgb_png(ctx.test_dir / "hotspot_a.png", a)
    pb = _write_rgb_png(ctx.test_dir / "hotspot_b.png", b)
    pair = {"a": pa, "b": pb, "out": str(ctx.test_dir / "hotspot_diff.png")}

    def call(op, args):
        return ctx.parse(img["dispatch"](op, json.dumps(args)))

    failed = call("diff", {**pair, "min_iou": 0.75})
    ctx.require("img_diff reports measured IoU failure", failed.get("verdict") == "fail", failed)
    ctx.require("aligned diff reports only original A hotspot", len(failed["hotspots"]) == 1, failed)
    hotspot = failed["hotspots"][0]
    x, y = hotspot["point_px"]
    ctx.check("hotspot is on the original A-only defect", hotspot["side"] == "a"
              and 390 <= x < 430 and 300 <= y < 380, hotspot)
    action = hotspot["next"]
    args = action["args"]
    ctx.check("next crop uses original top-left coordinates and native scale",
              action["op"] == "img_crop" and args["path"] == pa and args["scale"] == 1.0
              and abs(x - args["x"] - 160) <= 1 and abs(y - args["y"] - 160) <= 1, hotspot)
    crop = call("crop", {**args, "out": str(ctx.test_dir / "hotspot_crop.png")})
    ctx.check("native crop dispatch produces exact 320x320 ROI",
              crop.get("ok") and crop["out_size"] == [320, 320] and crop["scale"] == 1.0, crop)

    unaligned = call("diff", {**pair, "min_iou": 0.75, "align": False})
    ctx.check("unaligned diff maps each exclusive side to its own input",
              [h["next"]["args"]["path"] for h in unaligned["hotspots"]] == [pa, pb], unaligned)
    passed = call("diff", {**pair, "b": pa, "min_iou": 1})
    ctx.check("passing diff has no hotspot", passed.get("verdict") == "pass" and passed["hotspots"] == [], passed)
    unchanged = call("diff", pair)
    ctx.check("legacy diff keeps its optional-less receipt", unchanged.get("ok")
              and "verdict" not in unchanged and "hotspots" not in unchanged, unchanged)
    invalid = call("diff", {**pair, "min_iou": True})
    ctx.check("invalid floor is rejected", invalid.get("ok") is False and "min_iou" in invalid["error"], invalid)



def test_img_diff_blank_images_do_not_pass_iou_floor(ctx):
    dispatch = ctx.api("img")["dispatch"]
    for tone in (0, 255):
        blank = np.full((400, 400, 3), tone, dtype=np.uint8)
        blank_path = _write_rgb_png(ctx.test_dir / ("blank_%d.png" % tone), blank)
        pair = {"a": blank_path, "b": blank_path, "out": str(ctx.test_dir / "blank_diff.png")}
        legacy = ctx.parse(dispatch("diff", json.dumps(pair)))
        checked = ctx.parse(dispatch("diff", json.dumps({**pair, "min_iou": 0.95})))
        ctx.check("blank image does not supply silhouette gate evidence",
                  checked.get("verdict") == "degraded"
                  and checked.get("verdict_reason") == "unresolved_silhouette"
                  and checked.get("unresolved_silhouettes") == ["a", "b"]
                  and checked.get("measured_iou") is None and checked.get("hotspots") == [], checked)
        ctx.check("legacy blank measurement is unchanged",
                  "verdict" not in legacy and legacy["iou"] == checked["iou"]
                  and legacy["union_px"] == checked["union_px"], [legacy, checked])
        edge = blank.copy()
        edge[:40, 350:] = 255 - tone
        edge_path = _write_rgb_png(ctx.test_dir / ("edge_%d.png" % tone), edge)
        matched = ctx.parse(dispatch("diff", json.dumps({**pair, "a": edge_path, "b": edge_path,
                                                       "min_iou": 1})))
        ctx.check("dark or light foreground touching bounds remains measurable",
                  matched.get("verdict") == "pass" and matched.get("measured_iou") == 1
                  and matched["union_px"] == 2000, matched)
        mixed = ctx.parse(dispatch("diff", json.dumps({**pair, "a": edge_path, "min_iou": 0.95})))
        ctx.check("a single unresolved input prevents gate and ROI",
                  mixed.get("verdict") == "degraded"
                  and mixed.get("unresolved_silhouettes") == ["b"] and mixed.get("hotspots") == [], mixed)
