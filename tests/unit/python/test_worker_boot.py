"""Verify runtime/py/core/worker.py bootstraps kernel_boot standalone."""

import importlib.util
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[3]
WORKER_FILE = ROOT / "runtime" / "py" / "core" / "worker.py"


def test_worker_imports_without_pre_registered_dsh_kernel_boot(monkeypatch):
    monkeypatch.delitem(sys.modules, "dsh_kernel_boot", raising=False)
    monkeypatch.delitem(sys.modules, "kernel_boot", raising=False)
    core_dir = str(WORKER_FILE.parent)
    cleaned_path = [p for p in sys.path if p != core_dir]
    monkeypatch.setattr(sys, "path", cleaned_path)

    spec = importlib.util.spec_from_file_location("test_worker_standalone", WORKER_FILE)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    assert "dsh_kernel_boot" in sys.modules
    assert callable(mod.ensure_kernel)
    assert callable(mod.kernel_or_none)
