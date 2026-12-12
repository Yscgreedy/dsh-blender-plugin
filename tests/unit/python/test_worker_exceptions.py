# -*- coding: utf-8 -*-
"""Issue #101: worker.py must never swallow failures on write/manifest/checkpoint paths.

The hot headless worker is a long-lived process; a silent `except Exception: pass` on a
checkpoint save, a manifest read or a scene-state restore turns "the write failed" into
"nothing changed", which is exactly the class of bug this module is here to prevent.

These tests use a stub bpy (no Blender process) and pin three things:
  * a failed checkpoint save / manifest write emits an explicit DSH_WORKER_WARN line on
    stderr *and* a non-ok structured receipt;
  * a corrupt manifest.json surfaces in the receipt warnings instead of vanishing;
  * worker.py contains no bare `except Exception: pass` handlers at all.
"""
from __future__ import annotations

import ast
import hashlib
import importlib.util
import re
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
WORKER = ROOT / "runtime" / "py" / "core" / "worker.py"


class StubBpy:
    """Minimal bpy surface the checkpoint ops touch."""

    def __init__(self, save_error: BaseException | None = None) -> None:
        self.saved = []
        self.opened = []
        self.save_error = save_error
        self.objects = [type("Obj", (), {"name": name})() for name in ("Cube", "Mesh_0")]
        self.filepath = ""
        self.ops = types.SimpleNamespace(
            wm=types.SimpleNamespace(save_as_mainfile=self._save, open_mainfile=self._open)
        )
        self.data = types.SimpleNamespace(objects=self.objects, filepath="")
        self.context = types.SimpleNamespace(scene=types.SimpleNamespace())

    def _save(self, filepath, check_existing=False, copy=False):
        if self.save_error is not None:
            raise self.save_error
        Path(filepath).parent.mkdir(parents=True, exist_ok=True)
        Path(filepath).write_bytes(b"BLENDER-v300")
        self.saved.append({"filepath": filepath, "check_existing": check_existing, "copy": copy})
        return {"FINISHED"}

    def _open(self, filepath):
        if not Path(filepath).exists():
            raise RuntimeError("no such file: " + str(filepath))
        self.opened.append(filepath)
        self.data.filepath = filepath
        return {"FINISHED"}


@pytest.fixture()
def worker(monkeypatch, tmp_path):
    stub = StubBpy()
    kernel = types.ModuleType("dsh_rt_kernel")
    kernel.out_dir = str(tmp_path / "out")
    monkeypatch.setitem(sys.modules, "dsh_rt_kernel", kernel)
    monkeypatch.setitem(sys.modules, "bpy", stub)
    monkeypatch.setitem(sys.modules, "mathutils", types.ModuleType("mathutils"))
    monkeypatch.setitem(sys.modules, "math", __import__("math"))
    monkeypatch.delenv("DSH_WORKER_CHECKPOINT_DIR", raising=False)
    spec = importlib.util.spec_from_file_location("dsh_worker_exceptions_under_test", WORKER)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    module._CHECKPOINTS.clear()
    return module, stub, tmp_path


def test_failed_checkpoint_save_warns_on_stderr(worker, monkeypatch, capsys):
    module, _stub, tmp_path = worker
    bad = StubBpy(save_error=OSError("disk full"))
    monkeypatch.setitem(sys.modules, "bpy", bad)

    out = module._checkpoint({"label": "s1", "dir": str(tmp_path)})

    assert out["ok"] is False
    assert "OSError" in out["error"]
    assert out["path"].endswith("01_s1.blend")  # the attempted path is reported, not invented
    assert "DSH_WORKER_WARN checkpoint.save OSError: disk full" in capsys.readouterr().err


def test_manifest_write_failure_is_reported_not_swallowed(worker, monkeypatch, capsys):
    module, _stub, tmp_path = worker
    snap = module._snapshots()

    def boom(*_args, **_kwargs):
        raise OSError("manifest locked")

    monkeypatch.setattr(snap, "write_manifest", boom)
    out = module._checkpoint({"label": "s1", "dir": str(tmp_path)})

    assert out["ok"] is False
    assert "manifest locked" in out["error"]
    assert "DSH_WORKER_WARN checkpoint.save" in capsys.readouterr().err


def test_corrupt_manifest_is_visible_in_checkpoints_warnings(worker, tmp_path):
    module, _stub, _tmp = worker
    (tmp_path / "manifest.json").write_text("{broken json", encoding="utf-8")
    legacy = tmp_path / "01_old.blend"
    legacy.write_bytes(b"BLENDER-v300")

    listed = module._checkpoints({"dir": str(tmp_path)})

    assert listed["ok"] is True
    assert listed["count"] == 1  # the directory scan still finds the file
    kinds = [warn["kind"] for warn in listed["warnings"]]
    assert "manifest_unreadable" in kinds
    assert any(warn["fallback"] for warn in listed["warnings"])


def test_corrupt_manifest_warning_reaches_checkpoint_and_revert_receipts(worker, tmp_path):
    module, stub, _tmp = worker
    (tmp_path / "manifest.json").write_text("[] trailing", encoding="utf-8")
    (tmp_path / "01_legacy.blend").write_bytes(b"BLENDER-v300")

    saved = module._checkpoint({"label": "s1", "dir": str(tmp_path)})
    assert saved["ok"] is True
    assert "manifest_unreadable" in [w["kind"] for w in saved["warnings"]]

    (tmp_path / "manifest.json").write_text("{again broken", encoding="utf-8")
    restored = module._revert({"label": "s1", "dir": str(tmp_path)})

    assert restored["ok"] is True
    assert "manifest_unreadable" in [w["kind"] for w in restored["warnings"]]
    assert stub.opened  # the checkpoint was really loaded, not just claimed


def test_material_read_failure_is_marked_and_warned(worker, capsys):
    module, _stub, _tmp = worker

    class BadMaterial:
        name = "M_Bad"

        @property
        def diffuse_color(self):
            raise OSError("rna read failed")

    domains: list[str] = []
    info: dict = {"truncated": False}
    module._hash_materials([BadMaterial()], hashlib.sha256(), domains, info=info)

    assert "materials_unreadable" in domains
    assert info["truncated"] is True
    assert "DSH_WORKER_WARN digest.material OSError: rna read failed" in capsys.readouterr().err


def test_warn_appends_to_receipt_list(worker, capsys):
    module, _stub, _tmp = worker
    warnings: list[dict] = []
    text = module._warn("unit.where", ValueError("bad value"), warnings)
    assert "DSH_WORKER_WARN unit.where ValueError: bad value" in capsys.readouterr().err
    assert text == "ValueError: bad value"
    assert warnings == [{"where": "unit.where", "error": "ValueError: bad value"}]


def _broad_silent_handlers(source: str):
    handlers = []
    for node in ast.walk(ast.parse(source)):
        if not isinstance(node, ast.ExceptHandler):
            continue
        broad = node.type is None or (isinstance(node.type, ast.Name) and node.type.id == "Exception")
        only_pass = len(node.body) == 1 and isinstance(node.body[0], ast.Pass)
        if broad and only_pass:
            handlers.append(node.lineno)
    return handlers


def test_worker_has_no_bare_except_exception_pass():
    source = WORKER.read_text(encoding="utf-8")
    assert _broad_silent_handlers(source) == []
    assert re.search(r"except\s+Exception\s*:\s*\n\s*pass\b", source) is None


def test_critical_paths_emit_diagnostics_instead_of_passing():
    source = WORKER.read_text(encoding="utf-8")
    tree = ast.parse(source)
    critical = {"_checkpoint", "_revert", "_checkpoints", "_ck_load", "_checkpoint_store",
                "_scene_digest", "_hash_materials", "_exec", "_run_boot"}
    seen = set()
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef) or node.name not in critical:
            continue
        seen.add(node.name)
        segment = ast.get_source_segment(source, node) or ""
        assert _broad_silent_handlers(segment) == [], node.name
        if any(isinstance(child, ast.ExceptHandler) for child in ast.walk(node)):
            assert "_warn" in segment or "_with_store_warnings" in segment, node.name
    assert seen == critical
