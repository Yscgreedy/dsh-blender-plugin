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
    ranked = call("diff", {**pair, "min_iou": 0.75, "max_hotspots": 3})
    ctx.check("ranked alignment maps back to the same original A coordinates",
              ranked.get("hotspots") == failed["hotspots"], ranked)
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
        ranked = ctx.parse(dispatch("diff", json.dumps({**pair, "min_iou": 0.95, "max_hotspots": 3})))
        ctx.check("blank silhouettes do not return ranked crop hints",
                  ranked.get("verdict") == "degraded" and ranked["hotspots"] == [], ranked)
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


def test_img_diff_ranked_hotspots_keep_distinct_native_crops(ctx):
    dispatch = ctx.api("img")["dispatch"]
    a = np.full((800, 960, 3), 255, dtype=np.uint8)
    b = np.full((720, 880, 3), 255, dtype=np.uint8)
    a[70:170, 420:520] = b[70:170, 420:520] = 0
    a[28:118, 20:100] = 0
    a[580:630, 720:765] = 0
    b[335:430, 490:575] = 0
    pa = _write_rgb_png(ctx.test_dir / "ranked_a.png", a)
    pb = _write_rgb_png(ctx.test_dir / "ranked_b.png", b)
    out = str(ctx.test_dir / "ranked_diff.png")
    pair = {"a": pa, "b": pb, "out": out, "align": False}

    def call(op, args):
        return ctx.parse(dispatch(op, json.dumps(args)))

    failed = call("diff", {**pair, "min_iou": 0.9, "max_hotspots": 3})
    ctx.require("ranked ROI opts into three distinct defects", failed.get("verdict") == "fail"
                and len(failed["hotspots"]) == 3, failed)
    hints = failed["hotspots"]
    ctx.check("global rank uses exclusive native pixels, rather than preferring A",
              [h["side"] for h in hints] == ["b", "a", "a"]
              and [h["tile_exclusive_px"] for h in hints] == [8075, 7200, 2250], hints)
    for i, (hint, path, bounds) in enumerate(zip(hints, (pb, pa, pa),
                                               ((490, 335, 575, 430), (20, 28, 100, 118),
                                                (720, 580, 765, 630)))):
        x, y = hint["point_px"]
        x0, y0, x1, y1 = bounds
        args = hint["next"]["args"]
        ctx.check("hint %s points into the original defect" % i, args["path"] == path
                  and x0 <= x < x1 and y0 <= y < y1 and args["scale"] == 1.0, hint)
        actual = call("crop", {**args, "out": str(ctx.test_dir / ("ranked_crop_%s.png" % i))})
        ctx.check("hint %s executes as a native-resolution crop" % i,
                  actual.get("ok") and actual["out_size"] == [320, 320]
                  and actual["scale"] == 1.0, actual)
    ctx.check("upper-left defect clamps the crop inside the original image",
              hints[1]["next"]["args"]["x"] == 0 and hints[1]["next"]["args"]["y"] == 0, hints[1])
    one = call("diff", {**pair, "min_iou": 0.9, "max_hotspots": 1})
    ctx.check("max_hotspots=1 returns the same first-ranked defect", one.get("hotspots") == hints[:1], one)
    default = call("diff", {**pair, "min_iou": 0.9})
    ctx.check("omitting max_hotspots preserves at most one ROI per side in A/B order",
              [hint["side"] for hint in default["hotspots"]] == ["a", "b"], default)
    passed = call("diff", {**pair, "min_iou": 0, "max_hotspots": 3})
    ctx.check("no ranked crops appear on a passing gate",
              passed.get("verdict") == "pass" and passed["hotspots"] == [], passed)
    for invalid in (False, 0, 7, 1.5):
        got = call("diff", {**pair, "min_iou": 0.9, "max_hotspots": invalid})
        ctx.check("invalid max_hotspots is rejected", got.get("ok") is False
                  and "max_hotspots" in got["error"], got)
    ungated = call("diff", {**pair, "max_hotspots": 2})
    ctx.check("ranked crop hints require an explicit IoU failure gate",
              ungated.get("ok") is False and "min_iou" in ungated["error"], ungated)

    # Two neighboring tiles inside the same large patch are not distinct
    # repair targets when the suggested crops overlap in the original image.
    wide = b.copy()
    wide[290:430, 450:651] = 0
    wide_path = _write_rgb_png(ctx.test_dir / "ranked_wide.png", wide)
    one_patch = call("diff", {**pair, "a": pb, "b": wide_path,
                             "min_iou": 0.99, "max_hotspots": 6})
    ctx.check("overlapping crops of one broad defect are suppressed",
              one_patch.get("verdict") == "fail" and len(one_patch["hotspots"]) == 1, one_patch)


def test_img_diff_makes_one_native_sheet_only_for_a_failed_gate(ctx):
    import bpy

    dispatch = ctx.api("img")["dispatch"]
    a = np.full((800, 920, 3), 255, dtype=np.uint8)
    b = np.full((720, 880, 3), 255, dtype=np.uint8)
    a[200:240, 450:490] = b[200:240, 450:490] = 0
    a[24:88, 30:91] = [5, 5, 24]
    a[580:645, 700:782] = [18, 1, 1]
    b[40:113, 660:740] = [1, 4, 25]
    b[530:594, 20:87] = [2, 19, 1]
    a[590:600:2, 730:750:2] = [20, 1, 6]
    pa = _write_rgb_png(ctx.test_dir / "sheet_a.png", a)
    pb = _write_rgb_png(ctx.test_dir / "sheet_b.png", b)
    out = ctx.test_dir / "sheet_diff.png"
    destination = ctx.test_dir / "ranked_native_sheet.png"
    args = {"a": pa, "b": pb, "out": str(out), "align": False, "min_iou": 0.95, "max_hotspots": 4}

    def call(op, settings):
        return ctx.parse(dispatch(op, json.dumps(settings)))

    def rgba(path):
        image = bpy.data.images.load(str(path), check_existing=False)
        try:
            w, h = image.size
            data = np.empty(w * h * 4, dtype=np.float32)
            image.pixels.foreach_get(data)
            return data.reshape(h, w, 4)[::-1]
        finally:
            bpy.data.images.remove(image)

    baseline = call("diff", args)
    ctx.check("legacy ranked-only mode creates no sheet", "hotspot_sheet" not in baseline
              and not destination.exists(), baseline)
    found = call("diff", {**args, "hotspot_sheet": str(destination)})
    ctx.require("a failed gate creates one explicitly requested sheet",
                found.get("verdict") == "fail" and destination.is_file(), found)
    sheet = found["hotspot_sheet"]
    ctx.require("sheet reports four native-size panels and preserves ranked hotspots",
                sheet["ok"] and len(sheet["panels"]) == 4 and sheet["scale"] == 1
                and sheet["size"] == [976, 648] and found["hotspots"] == baseline["hotspots"], sheet)
    pixels = rgba(destination)
    ctx.check("no separate crop files are written automatically",
              len(list(ctx.test_dir.glob("*.png"))) == 4 and pixels.shape[:2] == (648, 976), sheet)
    for panel in sheet["panels"]:
        index = panel["hotspot_index"]
        hot = found["hotspots"][index]
        crop_args = hot["next"]["args"]
        x, y, w, h = panel["sheet_xywh"]
        sx, sy, sw, sh = panel["source_xywh"]
        point_x, point_y = hot["point_px"]
        ctx.check("panel coordinates are an exact translation of source coordinates",
                  (w, h) == (sw, sh) == (crop_args["w"], crop_args["h"])
                  and panel["source_path"] == crop_args["path"] and panel["side"] == hot["side"]
                  and panel["point_sheet_px"] == [x + point_x - sx, y + point_y - sy], panel)
        manual = ctx.test_dir / ("manual_%s.png" % index)
        crop = call("crop", {**crop_args, "out": str(manual)})
        ctx.check("sheet panel pixel-for-pixel matches img_crop(scale=1)",
                  crop["ok"] and np.array_equal(pixels[y:y + h, x:x + w], rgba(manual)), panel)

    prior = destination.read_bytes()
    repeated = call("diff", {**args, "hotspot_sheet": str(destination)})
    ctx.check("a preexisting sheet is never overwritten",
              repeated.get("verdict") == "fail" and repeated["hotspot_sheet"]["status"] == "error"
              and repeated["hotspot_sheet"]["reason"] == "destination_exists"
              and repeated["hotspots"] == found["hotspots"] and destination.read_bytes() == prior, repeated)
    unavailable = call("diff", {**args, "hotspot_sheet": str(destination / "native.png")})
    ctx.check("an unavailable destination leaves the failed gate and manual crop hints intact",
              unavailable.get("verdict") == "fail" and unavailable["hotspot_sheet"]["status"] == "error"
              and unavailable["hotspot_sheet"]["reason"] == "write_failed"
              and unavailable["hotspots"] == found["hotspots"], unavailable)
    new_file = ctx.test_dir / "skipped" / "nothing_to_write.png"
    passed = call("diff", {**args, "min_iou": 0, "hotspot_sheet": str(new_file)})
    blank = _write_rgb_png(ctx.test_dir / "sheet_blank.png", np.full((160, 160, 3), 255, dtype=np.uint8))
    degraded = call("diff", {**args, "b": blank, "hotspot_sheet": str(new_file)})
    ctx.check("pass and degraded modes explicitly skip the sheet without a write",
              passed.get("verdict") == "pass" and passed["hotspot_sheet"]["status"] == "skipped"
              and passed["hotspot_sheet"]["reason"] == "gate_passed"
              and degraded.get("verdict") == "degraded" and degraded["hotspot_sheet"]["status"] == "skipped"
              and degraded["hotspot_sheet"]["reason"] == "gate_degraded"
              and not new_file.parent.exists(), [passed, degraded])
    baseline_png = out.read_bytes()
    for conflict in (pa, str(out)):
        rejected = call("diff", {**args, "hotspot_sheet": conflict})
        ctx.check("the sheet may not alias a source image or the diff output",
                  rejected.get("ok") is False and "hotspot_sheet" in rejected["error"]
                  and out.read_bytes() == baseline_png, rejected)
    ungated = call("diff", {**args, "min_iou": None, "max_hotspots": None, "hotspot_sheet": str(new_file)})
    ctx.check("the sheet requires a measured failure gate",
              ungated.get("ok") is False and "min_iou" in ungated["error"] and not new_file.exists(), ungated)


def test_known_silhouette_defects_calibrate_gate_scope(ctx):
    """Separate positional registration, missing detail and captured shape error (#21).

    Integer rectangles give area/intersection truth without invoking the production
    masks. The 0.95 floor is only this fixture's control, not a product recommendation.
    """
    img = ctx.api("img")

    reference = np.full((128, 128, 3), 255, dtype=np.uint8)
    reference[40:80, 30:70] = 0  # Body: 1600 px.
    reference[56:64, 26:30] = 0  # Small detail: 32 px.
    reference[48:72, 70:80] = 0  # Large detail: 240 px.
    shifted = np.full_like(reference, 255)
    shifted[:, 9:] = reference[:, :-9]  # 9 px translation, no clipping.
    small_missing = reference.copy()
    small_missing[56:64, 26:30] = 255
    large_missing = reference.copy()
    large_missing[48:72, 70:80] = 255
    pa = _write_rgb_png(ctx.test_dir / "calibration-reference.png", reference)
    total = 1872

    def compare(name, pixels, *, align, inter, union, a_only, b_only, verdict):
        pb = _write_rgb_png(ctx.test_dir / (name + ".png"), pixels)
        args = {"a": pa, "b": pb, "align": align, "min_iou": 0.95,
                "out": str(ctx.test_dir / (name + "-diff.png"))}
        result = ctx.parse(img["dispatch"]("diff", json.dumps(args)))
        ctx.check(name + ": exact pixel ledger",
                  result.get("intersection_px") == inter and result.get("union_px") == union
                  and result.get("a_only_px") == a_only and result.get("b_only_px") == b_only, result)
        ctx.check(name + ": analytical IoU and calibrated outcome",
                  result.get("aligned_bbox") is align and result.get("measured_iou") is not None
                  and abs(result["measured_iou"] - inter / union) < 1e-8
                  and result.get("verdict") == verdict,
                  {"expected_iou": inter / union, "expected_verdict": verdict, "measured": result})

    compare("healthy", reference, align=False, inter=total, union=total,
            a_only=0, b_only=0, verdict="pass")
    # Each horizontal foreground interval shifts by 9: 40 occupied rows lose 360 px.
    compare("fixed-camera-translation", shifted, align=False, inter=total - 360, union=total + 360,
            a_only=360, b_only=360, verdict="fail")
    compare("bbox-translation-neutral", shifted, align=True, inter=total, union=total,
            a_only=0, b_only=0, verdict="pass")
    # The small deletion really happened even though the chosen global gate misses it.
    compare("small-detail-miss", small_missing, align=False, inter=total - 32, union=total,
            a_only=32, b_only=0, verdict="pass")
    compare("large-detail-captured", large_missing, align=False, inter=total - 240, union=total,
            a_only=240, b_only=0, verdict="fail")
