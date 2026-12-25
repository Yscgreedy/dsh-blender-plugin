"""Object-index ROI is byte-bound, top-left, and only counts sampled pixels."""
import importlib.util
import json
from pathlib import Path
import subprocess
import sys

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
TOOL = ROOT / "tools" / "object_index_roi.py"
SPEC = importlib.util.spec_from_file_location(
    "roi_test_manifest", ROOT / "runtime/py/render/passes_impl/manifest.py"
)
assert SPEC is not None and SPEC.loader is not None
MANIFEST = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MANIFEST)


def _capture(directory, *, raster=None, values=None):
    if values is None:
        values = [[0, 1, 1, 0, 2], [2, 1, 0, 2, 2], [2, 0, 1, 2, 0xFFFFFFFF], [0, 0, 1, 0xFFFFFFFF, 0]]
    pixels = np.array(values, dtype=np.uint32)
    manifest = MANIFEST.save_pass(
        "object_index", pixels, None, 7, value_range=[int(pixels.min()), int(pixels.max())],
        object_index_map={1: "丝扣 ", 2: "Bracket", 3: "Unsampled"},
        directory=str(directory), raster=raster,
    )
    return Path(MANIFEST.sidecar_path(manifest["path"]))


def _invoke(sidecar, *args):
    run = subprocess.run(
        [sys.executable, str(TOOL), str(sidecar), *args], check=False, capture_output=True, encoding="utf-8",
    )
    assert not run.stderr, run.stderr
    return run.returncode, json.loads(run.stdout)


def test_top_left_full_roi_reports_sampled_names_and_tight_boxes(tmp_path):
    sidecar = _capture(tmp_path, raster={"full_resolution": [12, 10], "origin": [3, 2]})
    exit_code, report = _invoke(sidecar, "--space", "full", "--roi", "4", "3", "8", "6")
    assert exit_code == 2
    assert report["verdict"] == "degraded" and report["reason"] == "unmapped_index"
    assert report["roi_local"] == [1, 1, 5, 4]
    assert report["roi_full"] == [4, 3, 8, 6]
    assert report["pixels"] == {"total": 12, "named": 6, "unassigned": 4, "unmapped": 2}
    assert [(item["id"], item["name"], item["count"], item["bbox_local"], item["bbox_full"])
            for item in report["objects"]] == [
        (1, "丝扣 ", 3, [1, 1, 3, 4], [4, 3, 6, 6]),
        (2, "Bracket", 3, [3, 1, 5, 3], [6, 3, 8, 5]),
    ]


def test_local_only_and_partition_independent_of_limit(tmp_path):
    sidecar = _capture(tmp_path)
    code, report = _invoke(sidecar, "--roi", "1", "1", "5", "4", "--limit", "1")
    assert code == 2 and report["roi_full"] is None and report["objects"][0]["bbox_full"] is None
    assert report["pixels"] == {"total": 12, "named": 6, "unassigned": 4, "unmapped": 2}
    assert len(report["objects"]) == 1 and report["omitted_named_objects"] == 1
    code, report = _invoke(sidecar, "--space", "full", "--roi", "1", "1", "5", "4")
    assert code != 0 and report["verdict"] == "degraded" and report["reason"] == "unknown_full_frame"


def test_same_size_same_range_array_substitution_fails_before_attribution(tmp_path):
    sidecar = _capture(tmp_path)
    pixels = np.load(sidecar.with_suffix(".npy"), allow_pickle=False)
    np.save(sidecar.with_suffix(".npy"), pixels[:, ::-1].copy())
    code, report = _invoke(sidecar)
    assert code != 0 and report == {"verdict": "fail", "reason": "array_sha256_mismatch"}


def test_old_sidecar_still_collects_but_not_content_verified(tmp_path):
    sidecar = _capture(tmp_path)
    data = json.loads(sidecar.read_text(encoding="utf-8"))
    del data["array_sha256"]
    sidecar.write_text(json.dumps(data), encoding="utf-8")
    assert MANIFEST.load_manifest(sidecar) == data
    code, report = _invoke(sidecar)
    assert code != 0 and report == {"verdict": "degraded", "reason": "missing_array_sha256"}


def test_outside_crop_is_not_clipped_or_misattributed(tmp_path):
    sidecar = _capture(tmp_path, raster={"full_resolution": [12, 10], "origin": [3, 2]})
    code, report = _invoke(sidecar, "--space", "full", "--roi", "2", "3", "8", "6")
    assert code != 0 and report == {"verdict": "fail", "reason": "roi_outside_capture"}



def test_known_sample_is_pass_and_zero_is_not_an_object(tmp_path):
    sidecar = _capture(tmp_path, values=[[0, 1, 0], [2, 2, 0]])
    code, report = _invoke(sidecar)
    assert code == 0 and report["verdict"] == "pass"
    assert report["pixels"] == {"total": 6, "named": 3, "unassigned": 3, "unmapped": 0}
    assert [item["id"] for item in report["objects"]] == [2, 1]
