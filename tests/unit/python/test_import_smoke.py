# -*- coding: utf-8 -*-
"""Import smoke checks replacing the legacy modules_selftest.py (no Blender).

modules_selftest.py used to run inside Blender and call K.dsh_*_api for nine
modules. That is a Blender-integration concern (the APIs are only assembled by
the kernel inside Blender) and it is now covered by the Blender E2E layer and by
per-module unit tests. What remains valuable on every PR is cheaper and stricter:

  1. every Python file in the repo compiles (syntax gate, no bpy import).
      "in the repo" is literal: the walk stops at vendored / generated trees
      (runtime/ext/venv, any **/site-packages, **/node_modules, __pycache__,
      .git, .venv, venv) because those are third-party code, not our source --
      compiling ~4800 open3d/IPython files bought no coverage and cost ~8.5s;
  2. no top-level runtime/*.py module exists: every public name lives in a
      domain package, so a flat file cannot silently grow a second copy;
  3. the modules that only need bpy + the kernel import cleanly against the
     maintained bpy stub, and expose their documented entry points;
  4. modules that genuinely need bmesh / numpy keep failing with that exact
     dependency name -- the boundary is pinned, not papered over with skips.

Real behaviour is exercised by tests/unit/python/test_*.py (logic) and
tests/e2e/blender (inside Blender). This file never claims Blender coverage.
"""
import importlib
import importlib.util
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
RUNTIME = ROOT / "runtime"

IMPORTABLE = {
    "runtime.py.core.contract": ["CONTRACT_VERSION", "c_check_interface", "c_evidence", "c_ledger"],
    "runtime.py.core.gate": ["GATE_VERSION", "gate_dispatch", "gate_help", "gate_run", "_eval_node"],
    "runtime.py.core.txn": ["TXN_VERSION", "t_dispatch", "t_help", "t_ops"],
    "runtime.py.render.view": ["VIEW_VERSION", "host_scene_items", "host_capture", "capture"],
    "runtime.py.export.deliver": ["DELIVER_VERSION", "d_dispatch", "d_ops", "deliver_export"],
    "runtime.py.geometry.generator": ["GENERATOR_VERSION", "generator_dispatch", "generator_help", "generator_run"],
    "runtime.py.geometry.uv_tools": ["UV_VERSION", "uv_dispatch", "uv_help", "uv_unwrap"],
    "runtime.py.core.runner": ["RUNNER_VERSION", "dsh_loop_start", "dsh_loop_status", "dsh_loop_help"],
    "runtime.py.core.planner": ["PLAN_VERSION", "p_dispatch", "p_help", "p_build"],
    "runtime.py.core.presets": ["PRESET_VERSION", "p_dispatch", "p_help", "p_apply"],
    "runtime.py.core.perf": ["PERF_VERSION", "dsh_perf_analyze", "dsh_perf_apply", "dsh_perf_help"],
    "runtime.py.core.offline_bootstrap": ["boot"],
}

BLENDER_ONLY = {
    "runtime.py.geometry.geo": "bmesh",
    "runtime.py.geometry.mesh_fix": "bmesh",
    "runtime.py.render.montage": "numpy",
    "runtime.py.render.qc": "numpy",
}


@pytest.fixture(scope="module")
def booted_runtime():
    """Install the bpy stub, a stub kernel and the real kernel kit once."""
    sys.path.insert(0, str(ROOT))
    sys.path.insert(0, str(ROOT / "tests" / "helpers"))
    import bpy_stub
    bpy_stub.install()
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules.setdefault("dsh_rt_kernel", kernel)
    kit_path = RUNTIME / "py" / "core" / "kit.py"
    exec(compile(kit_path.read_text(encoding="utf-8"), str(kit_path), "exec"), {})
    # Keep the bpy stub installed: other add-on test modules import it at module
    # import time and rely on sys.modules["bpy"] staying mapped for the session.
    yield


#: The three trees this gate actually owns. Anything else on disk (vendored
#: venvs, build output, caches, VCS data) is not ours to compile.
SOURCE_ROOTS = (
    ("runtime", RUNTIME),
    ("extension", ROOT / "extension"),
    ("tests", ROOT / "tests"),
)

#: Independent oracle for the prune: if any of these names shows up in a
#: scanned path, the walk leaked back into vendored/generated territory.
VENDORED_PARTS = (
    "site-packages",
    "node_modules",
    "__pycache__",
    ".git",
    ".venv",
    "venv",
)

#: Floor per tree (real counts: runtime 204, extension 77, tests 152). The
#: floors are deliberately close to the real size: a prune that cuts too deep
#: (for example eating a whole domain package) must fail here, not silently
#: shrink the gate.
SOURCE_FLOORS = (("runtime", 180), ("extension", 70), ("tests", 140))


def python_files(source_tree):
    """Every repository-owned .py under runtime/ extension/ tests/."""
    files = []
    for _owner, base in SOURCE_ROOTS:
        files.extend(source_tree.files(base))
    return files


def test_every_python_file_compiles(source_tree):
    files = python_files(source_tree)
    assert len(files) > 100, f"only {len(files)} python files found under runtime/extension/tests"

    # 归属与剪枝都按相对路径判定（不额外 stat 磁盘：434 次 resolve 在 Windows 上很贵）。
    relatives = {path: source_tree.rel(path) for path in files}

    # 剪枝生效：结果里不允许出现任何第三方 / 生成物路径。
    leaked = [
        relatives[path]
        for path in files
        if any(part.lower() in VENDORED_PARTS for part in path.parts)
    ]
    assert leaked == [], f"vendored paths must not be compiled: {leaked[:10]}"
    assert not any("site-packages" in rel for rel in relatives.values())

    # 归属显式：三个源码根各自都要有真实体量，而不是靠第三方文件凑总数。
    counts = {}
    for rel in relatives.values():
        owner = rel.split("/", 1)[0]
        counts[owner] = counts.get(owner, 0) + 1
    for owner, floor in SOURCE_FLOORS:
        assert counts.get(owner, 0) >= floor, f"{owner}/ only contributed {counts.get(owner, 0)} python files"
    assert sorted(counts) == ["extension", "runtime", "tests"], counts

    # 采样锚点：走到的确实是仓库自己的代码，不是空壳。
    anchors = {
        "runtime/py/core/kit.py",
        "runtime/py/core/kernel_boot.py",
        "runtime/py/geometry/geo.py",
        "extension/dsh_blender_bridge/transport.py",
        "tests/unit/python/test_import_smoke.py",
        "tests/conftest.py",
    }
    listed = set(relatives.values())
    missing = sorted(anchors - listed)
    assert missing == [], f"walk missed repository files: {missing}"

    for path in files:
        source = source_tree.source(path)
        compile(source, str(path), "exec")


def test_runtime_has_no_flat_modules():
    flat = sorted(path.name for path in RUNTIME.glob("*.py"))
    assert flat == [], f"flat runtime modules must be gone after the domain split: {flat}"


def test_importable_modules_expose_documented_entry_points(booted_runtime):
    for name, expected in IMPORTABLE.items():
        module = importlib.import_module(name)
        missing = [attr for attr in expected if not hasattr(module, attr)]
        assert not missing, f"{name} lost {missing}"


def test_blender_only_dependencies_fail_by_name(booted_runtime, monkeypatch):
    # Honest boundary: these import bmesh/numpy and cannot run outside Blender.
    # The assertion pins the dependency name instead of skipping silently.
    # A developer venv may also carry numpy for type checking; simulate its
    # absence so the boundary is still exercised rather than skipped.
    numpy_installed = importlib.util.find_spec("numpy") is not None
    for name, dependency in BLENDER_ONLY.items():
        if dependency == "numpy" and numpy_installed:
            monkeypatch.setitem(sys.modules, "numpy", None)
        with pytest.raises(ModuleNotFoundError) as excinfo:
            importlib.import_module(name)
        assert excinfo.value.name == dependency, f"{name} failed for {excinfo.value.name!r}, expected {dependency!r}"


def test_domain_module_is_the_only_implementation(booted_runtime):
    gate = importlib.import_module("runtime.py.core.gate")
    assert gate.gate_dispatch.__module__.startswith("runtime.py.core.gate")
    assert gate.gate_run.__module__.startswith("runtime.py.core.gate")
