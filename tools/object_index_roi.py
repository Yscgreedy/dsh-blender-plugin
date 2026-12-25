"""Attribute sampled pixels in a frozen Object Index capture; never infer occlusion."""
from __future__ import annotations

import argparse
import hashlib
from io import BytesIO
import json
from pathlib import Path, PureWindowsPath
import re
import sys

import numpy as np


class Unavailable(ValueError):
    """Evidence is insufficient, not a negative object observation."""


def _raster_frame(raster, width, height):
    if not isinstance(raster, dict):
        return None, None
    full, origin = raster.get("full_resolution"), raster.get("origin")
    if not all(isinstance(pair, list) and len(pair) == 2
               and all(type(n) is int for n in pair) for pair in (full, origin)):
        return None, None
    if any(offset < 0 or offset + length > bound
           for offset, length, bound in zip(origin, (width, height), full)):
        return None, None
    return full, origin


def _names(value):
    if not isinstance(value, dict) or not value:
        raise ValueError("invalid_object_index_map")
    if any(not re.fullmatch(r"[1-9][0-9]{0,9}", key) or int(key) > 0xFFFFFFFF
           or not isinstance(name, str) or not name.strip() for key, name in value.items()):
        raise ValueError("invalid_object_index_map")
    if len(set(value.values())) != len(value):
        raise ValueError("ambiguous_object_index_map")
    return {int(key): name for key, name in value.items()}


def _read_capture(sidecar):
    meta = json.loads(sidecar.read_text(encoding="utf-8"))
    if not isinstance(meta, dict):
        raise ValueError("invalid_manifest")
    frame = meta.get("frame")
    pixels_path = sidecar.with_suffix(".npy")
    resolution = meta.get("resolution")
    if (type(frame) is not int or frame < 0 or sidecar.name != f"object_index_{frame:04d}.json"
            or not isinstance(meta.get("path"), str) or PureWindowsPath(meta["path"]).name != pixels_path.name
            or (meta.get("dtype"), meta.get("coord_space"), meta.get("unit")) != ("uint32", "index", "index")
            or not isinstance(resolution, list) or len(resolution) != 2
            or any(type(n) is not int or n < 1 for n in resolution)):
        raise ValueError("invalid_object_index_manifest")
    digest = meta.get("array_sha256")
    if digest is None:
        raise Unavailable("missing_array_sha256")
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("invalid_array_sha256")
    # Read the sibling explicitly, not an arbitrary path from JSON. Hash and decode
    # the same bytes so a later file replacement cannot break that association.
    payload = pixels_path.read_bytes()
    if hashlib.sha256(payload).hexdigest() != digest:
        raise ValueError("array_sha256_mismatch")
    pixels = np.load(BytesIO(payload), allow_pickle=False)
    if (not isinstance(pixels, np.ndarray) or pixels.dtype.name != "uint32"
            or pixels.shape != tuple(reversed(resolution))):
        raise ValueError("unexpected_object_index_pixels")
    return pixels, meta, _names(meta.get("object_index_map"))


def _translate(box, dx, dy):
    x0, y0, x1, y1 = box
    return [x0 + dx, y0 + dy, x1 + dx, y1 + dy]


def _local_roi(roi, space, origin, width, height):
    if space == "full" and origin is None:
        raise Unavailable("unknown_full_frame")
    if roi is None:
        return [0, 0, width, height]
    local = _translate(roi, -origin[0], -origin[1]) if space == "full" else roi
    x0, y0, x1, y1 = local
    if not (0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height):
        raise ValueError("roi_outside_capture")
    return local


def _bbox(pixels, index, x0, y0):
    mask = pixels == index
    rows = np.flatnonzero(np.any(mask, axis=1))
    cols = np.flatnonzero(np.any(mask, axis=0))
    return [x0 + int(cols[0]), y0 + int(rows[0]), x0 + int(cols[-1]) + 1, y0 + int(rows[-1]) + 1]


def _summarize(pixels, local, origin, names, limit):
    x0, y0, x1, y1 = local
    region = pixels[y0:y1, x0:x1]
    indices, counts = np.unique(region, return_counts=True)
    observed = {int(index): int(count) for index, count in zip(indices, counts)}
    named = sorted(((index, observed[index]) for index in observed if index in names),
                   key=lambda pair: (-pair[1], pair[0]))
    unassigned = observed.get(0, 0)
    named_pixels = sum(count for _, count in named)
    unmapped = int(region.size) - unassigned - named_pixels
    objects = []
    for index, count in named[:limit]:
        box = _bbox(region, index, x0, y0)
        objects.append({"id": index, "name": names[index], "count": count,
                        "bbox_local": box, "bbox_full": _translate(box, *origin) if origin is not None else None})
    return {
        "pixels": {"total": int(region.size), "named": named_pixels, "unassigned": unassigned, "unmapped": unmapped},
        "objects": objects,
        "omitted_named_objects": len(named) - len(objects),
    }


def analyze(sidecar, roi=None, space="local", limit=12):
    if not 1 <= limit <= 32:
        raise ValueError("limit_out_of_range")
    pixels, meta, names = _read_capture(sidecar)
    height, width = pixels.shape
    full, origin = _raster_frame(meta.get("raster"), width, height)
    local = _local_roi(roi, space, origin, width, height)
    attribution = _summarize(pixels, local, origin, names, limit)
    unmapped = attribution["pixels"]["unmapped"]
    return {
        "verdict": "degraded" if unmapped else "pass",
        **({"reason": "unmapped_index"} if unmapped else {}),
        "frame": meta["frame"],
        "array_sha256": meta["array_sha256"],
        "capture_resolution": [width, height],
        "full_resolution": full,
        "roi_local": local,
        "roi_full": _translate(local, *origin) if origin is not None else None,
        **attribution,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sidecar", type=Path, help="captured object_index_FRAME.json beside its .npy")
    parser.add_argument("--roi", nargs=4, type=int, metavar=("X0", "Y0", "X1", "Y1"),
                        help="top-left, half-open rectangle; defaults to the whole capture")
    parser.add_argument("--space", choices=("local", "full"), default="local")
    parser.add_argument("--limit", type=int, default=12, help="at most 1–32 named objects, sorted by pixel count")
    args = parser.parse_args()
    try:
        report = analyze(args.sidecar, args.roi, args.space, args.limit)
    except Unavailable as exc:
        report = {"verdict": "degraded", "reason": str(exc)}
    except (OSError, EOFError, json.JSONDecodeError, UnicodeError):
        report = {"verdict": "fail", "reason": "unreadable_capture"}
    except ValueError as exc:
        report = {"verdict": "fail", "reason": str(exc)}
    print(json.dumps(report))
    return {"pass": 0, "fail": 1, "degraded": 2}[report["verdict"]]


if __name__ == "__main__":
    sys.exit(main())
