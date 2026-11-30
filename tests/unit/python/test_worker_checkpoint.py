# -*- coding: utf-8 -*-
"""File-level checkpoint stack in the hot headless worker (blender_run action=worker).

Field report: three discarded iterations were recovered only by hand-saving five
intermediate .blend files. The worker now owns a checkpoint stack; these tests pin
the stack, the naming, the manifest persistence and the revert target selection with a
stub bpy (no Blender required).

The stack itself is core/snapshots.py (shared with blender_session(action="txn")), so
these tests also cover the two-way view: a checkpoint written here shows up in the txn
store and an old txn snapshot / old index.json is still readable from the worker side.
"""
from __future__ import annotations

import importlib.util
import json
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
WORKER = ROOT / "runtime" / "py" / "core" / "worker.py"


class StubBpy:
    """Minimal bpy surface the checkpoint ops touch."""

    def __init__(self) -> None:
        self.saved = []
        self.opened = []
        self.objects = [type("Obj", (), {"name": name})() for name in ("Cube", "Mesh_0")]
        self.filepath = ""
        ops = types.SimpleNamespace(
            wm=types.SimpleNamespace(
                save_as_mainfile=self._save, open_mainfile=self._open
            )
        )
        self.ops = ops
        self.data = types.SimpleNamespace(objects=self.objects, filepath="")
        self.context = types.SimpleNamespace(scene=types.SimpleNamespace())

    def _save(self, filepath, check_existing=False, copy=False):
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
    # The txn-side store root is K.out_dir; pin it to tmp so the worker never reads (or
    # counts) snapshots of whoever is running the suite.
    kernel = types.ModuleType("dsh_rt_kernel")
    kernel.out_dir = str(tmp_path / "out")
    monkeypatch.setitem(sys.modules, "dsh_rt_kernel", kernel)
    monkeypatch.setitem(sys.modules, "bpy", stub)
    monkeypatch.setitem(sys.modules, "mathutils", types.ModuleType("mathutils"))
    monkeypatch.setitem(sys.modules, "math", __import__("math"))
    monkeypatch.delenv("DSH_WORKER_CHECKPOINT_DIR", raising=False)
    spec = importlib.util.spec_from_file_location("dsh_worker_under_test", WORKER)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    module._CHECKPOINTS.clear()
    return module, stub, tmp_path


def test_checkpoint_writes_a_file_and_pushes_the_stack(worker):
    module, stub, tmp_path = worker
    out = module._checkpoint({"label": "s1 raw", "dir": str(tmp_path)})

    assert out["ok"] is True
    assert out["count"] == 1
    assert out["store"] == "unified"
    record = out["checkpoint"]
    assert Path(record["path"]).exists()
    assert Path(record["path"]).name == "01_s1_raw.blend"
    assert record["objects"] == 2
    assert stub.saved[0]["copy"] is True  # the worker keeps its own filepath
    assert out["revert"].endswith('label="s1_raw"')


def test_manifest_persists_across_process_restarts(worker):
    module, _stub, tmp_path = worker
    module._checkpoint({"label": "s1", "dir": str(tmp_path)})
    module._checkpoint({"label": "s2", "dir": str(tmp_path)})

    manifest = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["version"] == 1
    assert [row["label"] for row in manifest["rows"]] == ["s1", "s2"]

    module._CHECKPOINTS.clear()
    listed = module._checkpoints({"dir": str(tmp_path)})
    assert listed["count"] == 2
    assert listed["last"]["label"] == "s2"
    assert all(row["exists"] for row in listed["stack"])


def test_revert_loads_the_named_checkpoint_last_opens_the_newest(worker):
    module, stub, tmp_path = worker
    module._checkpoint({"label": "s1", "dir": str(tmp_path)})
    module._checkpoint({"label": "s2", "dir": str(tmp_path)})

    named = module._revert({"label": "s1", "dir": str(tmp_path)})
    assert named["ok"] is True
    assert Path(named["restored_from"]["path"]).name == "01_s1.blend"
    assert stub.opened[-1].endswith("01_s1.blend")

    last = module._revert({"label": "last", "dir": str(tmp_path)})
    assert last["ok"] is True
    assert last["restored_from"]["label"] == "s2"


def test_revert_reports_unknown_and_missing_files(worker):
    module, _stub, tmp_path = worker
    missing = module._revert({"label": "nope", "dir": str(tmp_path)})
    assert missing["ok"] is False
    assert missing["error"] == "没有匹配的 checkpoint"
    assert missing["known"] == []

    out = module._checkpoint({"label": "s1", "dir": str(tmp_path)})
    Path(out["checkpoint"]["path"]).unlink()
    gone = module._revert({"label": "s1", "dir": str(tmp_path)})
    assert gone["ok"] is False
    assert gone["error_code"] == "file_missing"
    assert "已不在磁盘" in gone["error"]


def test_checkpoints_sees_the_txn_snapshot_directory(worker):
    """B：一边 list 看得见另一边已有的旧回退点（不因为迁移把用户档变不可见）。"""
    module, stub, tmp_path = worker
    txn_dir = tmp_path / "out" / "snapshots"
    txn_dir.mkdir(parents=True, exist_ok=True)
    legacy = txn_dir / "before_join.blend"          # 旧 txn 命名，没有清单
    legacy.write_bytes(b"BLENDER-v300")

    listed = module._checkpoints({"dir": str(tmp_path)})
    labels = [row["label"] for row in listed["stack"]]
    assert "before_join" in labels
    assert str(txn_dir) in listed["dirs"]

    restored = module._revert({"label": "before_join", "dir": str(tmp_path)})
    assert restored["ok"] is True
    assert Path(restored["restored_from"]["path"]) == legacy
    assert stub.opened[-1] == str(legacy)


def test_checkpoint_is_visible_from_the_txn_directory(worker):
    """B（反向）：worker 存的档，txn 侧按同一份清单看得见（同一 label / 同一路径）。"""
    module, _stub, tmp_path = worker
    out = module._checkpoint({"label": "s3", "dir": str(tmp_path)})

    txn_manifest_dir = tmp_path  # txn 读 worker 目录时用的是同一份 manifest.json
    manifest = json.loads((txn_manifest_dir / "manifest.json").read_text(encoding="utf-8"))
    row = manifest["rows"][-1]
    assert row["label"] == "s3"
    assert row["path"] == out["checkpoint"]["path"]
    assert row["file"] is None and row["filepath"] == ""   # 未保存场景：两边都读到空出处
