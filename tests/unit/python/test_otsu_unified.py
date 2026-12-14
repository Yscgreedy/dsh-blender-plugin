"""Unit tests for the unified Otsu threshold module and its four callers (#98)."""

import pathlib
import sys
import types

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parents[3]
PY_DIR = ROOT / "runtime" / "py"
CORE_DIR = PY_DIR / "core"  # `import kit` 的 sys.path 入口
SHARED_DIR = PY_DIR / "_shared"  # `_shared.otsu` 回退导入的 sys.path 入口


def _load_callers():
    """Import callers lazily at test execution time so pytest collection does not pre-populate sys.modules."""
    for _p in (str(ROOT), str(PY_DIR), str(CORE_DIR), str(SHARED_DIR)):
        if _p not in sys.path:
            sys.path.insert(0, _p)
    if "bpy" not in sys.modules:
        sys.modules["bpy"] = types.SimpleNamespace(data=types.SimpleNamespace(images=None))
    if "dsh_kernel_boot" not in sys.modules:
        import kernel_boot

        sys.modules["dsh_kernel_boot"] = kernel_boot
    import kit  # noqa: F401
    from runtime.py._shared.otsu import otsu_threshold
    from runtime.py.geometry import shapesolve
    from runtime.py.render.imgtools_impl import common as img_common
    from runtime.py.render.qc_impl import align as qc_align
    from runtime.py.render.visualreport_impl import image as vr_image

    return otsu_threshold, shapesolve, img_common, qc_align, vr_image


def test_otsu_monochrome_and_empty_inputs():
    otsu_threshold, shapesolve, img_common, qc_align, vr_image = _load_callers()
    assert otsu_threshold(np.array([]), empty_default=None) is None
    assert otsu_threshold(np.full((16, 16), 0.5, dtype=np.float32), empty_default=0.25) == 0.25

    assert shapesolve._otsu_threshold(np.full((16, 16), 1.0, dtype=np.float32)) is None
    assert shapesolve._otsu_threshold(np.array([], dtype=np.float32)) is None
    assert img_common._otsu(np.full((16, 16), 0.4, dtype=np.float32)) == 0.5
    assert qc_align._otsu(np.zeros((16, 16), dtype=np.float32)) == 0.0
    assert vr_image._otsu(np.full((16, 16), 0.7, dtype=np.float32)) == 0.10


def test_shapesolve_clean_bimodal_midpoint_and_jitter():
    _, shapesolve, _, _, _ = _load_callers()
    # Pure black (0.0) foreground on pure white (1.0) background -> midpoint ~0.50
    img_bw = np.ones((64, 64), dtype=np.float32)
    img_bw[16:48, 16:48] = 0.0
    thr_bw = shapesolve._otsu_threshold(img_bw)
    assert thr_bw is not None and 0.45 <= thr_bw <= 0.55

    # Dark gray (0.18 with 0.185 jitter) on white (1.0) -> midpoint ~0.59, keeps all 2500 fg pixels
    img_gray = np.ones((100, 100), dtype=np.float32)
    img_gray[25:75, 25:75] = 0.18
    img_gray[30:40, 30:40] = 0.185
    thr_gray = shapesolve._otsu_threshold(img_gray)
    assert thr_gray is not None and 0.50 <= thr_gray <= 0.68
    fg_pixels = int(np.sum(img_gray < thr_gray))
    assert fg_pixels == 2500


def test_high_key_low_contrast_bimodal():
    _, shapesolve, img_common, _, vr_image = _load_callers()
    # High-key background 0.96 with subtle foreground 0.80
    img = np.full((64, 64), 0.96, dtype=np.float32)
    img[20:44, 20:44] = 0.80
    thr = shapesolve._otsu_threshold(img)
    assert thr is not None and 0.80 < thr < 0.96
    assert 0.80 < vr_image._otsu(img) < 0.96
    assert 0.80 < img_common._otsu(img) < 0.96


def test_all_four_callers_delegate_to_shared_otsu():
    otsu_threshold, shapesolve, img_common, qc_align, vr_image = _load_callers()
    for mod in (shapesolve, img_common, qc_align, vr_image):
        assert mod.otsu_threshold is otsu_threshold
    # qc_align handles dynamic >1.0 range
    dist = np.zeros((32, 32), dtype=np.float32)
    dist[8:24, 8:24] = 2.0
    thr_qc = qc_align._otsu(dist, bins=64)
    assert 0.8 <= thr_qc <= 1.2
