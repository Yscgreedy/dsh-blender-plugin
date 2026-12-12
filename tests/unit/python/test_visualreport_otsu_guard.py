"""Unit tests for visualreport Otsu floor degeneration guard."""

import pathlib
import sys
import types

ROOT = pathlib.Path(__file__).resolve().parents[3]
CORE_DIR = ROOT / "runtime" / "py" / "core"
for _p in (str(ROOT), str(CORE_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

if "bpy" not in sys.modules:
    sys.modules["bpy"] = types.SimpleNamespace(data=types.SimpleNamespace(images=None))
if "dsh_kernel_boot" not in sys.modules:
    import kernel_boot
    sys.modules["dsh_kernel_boot"] = kernel_boot
import kit  # noqa: E402,F401

from runtime.py.render.visualreport_impl import process as vr_proc  # noqa: E402


def _opts():
    return {
        "iou_fail": 0.85,
        "iou_pass": 0.90,
        "max_missing_frac": 0.10,
        "max_extra_frac": 0.15,
    }


def test_otsu_degenerated_detects_high_key_floor_collapse():
    rinfo = {"source": "otsu", "thr": 0.03, "bg": [1.0, 1.0, 1.0], "fg_frac": 0.28}
    ninfo = {"source": "otsu", "thr": 0.22, "bg": [0.1, 0.1, 0.1], "fg_frac": 0.11}
    assert vr_proc._otsu_degenerated(rinfo, ninfo) is True

    # Normal Otsu threshold on dark/medium background should NOT trigger
    normal_r = {"source": "otsu", "thr": 0.24, "bg": [0.15, 0.15, 0.15], "fg_frac": 0.25}
    assert vr_proc._otsu_degenerated(normal_r, ninfo) is False


def test_judge_downgrades_to_degraded_when_ref_mask_degenerated():
    metrics = {"iou": 0.7754, "missing_frac": 0.224, "extra_frac": 0.01}
    verdict, reasons, degraded = vr_proc._judge(
        metrics, [], {"resized": False, "masks_empty": False, "ref_mask_degenerated": True}, _opts()
    )
    assert verdict == "degraded"
    assert any("Otsu" in d or "0.03" in d for d in degraded)


def test_judge_keeps_fail_when_ref_mask_is_valid():
    metrics = {"iou": 0.70, "missing_frac": 0.25, "extra_frac": 0.02}
    verdict, reasons, degraded = vr_proc._judge(
        metrics, [], {"resized": False, "masks_empty": False, "ref_mask_degenerated": False}, _opts()
    )
    assert verdict == "fail"
    assert len(reasons) >= 1


def test_otsu_midpoint_tiebreak_avoids_false_degeneration_on_clean_white_bg():
    import numpy as np
    from runtime.py.render.qc_impl import align as qc_align
    from runtime.py.render.visualreport_impl import image as vr_img

    # Clean dark square (0.18) on pure white (1.0), matching E2E visualreport.square_img
    img = np.ones((160, 160, 3), dtype=np.float32)
    img[35:125, 35:125, :] = 0.18

    _, vr_info = vr_img._mask_auto_own(img)
    _, qc_info = qc_align.qc_mask_auto(img)
    assert vr_info["thr"] > 0.30
    assert qc_info["thr"] > 0.30
    assert vr_proc._otsu_degenerated(vr_info, vr_info) is False
    assert vr_proc._otsu_degenerated(qc_info, qc_info) is False
