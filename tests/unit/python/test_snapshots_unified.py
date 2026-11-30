# -*- coding: utf-8 -*-
"""Unified file-level rollback store (core/snapshots.py).

Before this slice the plugin had two stores and neither could see the other:
txn.snapshot wrote "<out>/snapshots/<label>.blend" with the list living in an in-memory
dict (gone after a restart), while worker.checkpoint wrote "<frame>/dsh-checkpoints/NN_label.blend"
plus an "index.json" stack. This file pins the
single layout / manifest format / list-resolve-prune implementation, the legacy read
paths (old files, old index), the label rule and the prune blast radius — no Blender.
"""
from __future__ import annotations

import importlib.util
import json
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
CORE = ROOT / "runtime" / "py" / "core"
SNAPSHOTS = CORE / "snapshots.py"
TXN = CORE / "txn.py"
KIT = CORE / "kit.py"


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def _blend(path, payload=b"BLENDER-v300"):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(payload)
    return path


@pytest.fixture()
def snap():
    """The store layer under the name both callers load it as (dsh_snapshots)."""
    sys.modules.pop("dsh_snapshots", None)
    module = _load("dsh_snapshots_under_test", SNAPSHOTS)
    sys.modules["dsh_snapshots"] = module
    try:
        yield module
    finally:
        sys.modules.pop("dsh_snapshots", None)


def _saver(path):
    _blend(path)


# ---------------------------------------------------------------- 一侧写的，另一侧看得见

def test_new_snapshot_is_visible_from_both_stores(snap, tmp_path):
    txn_store = snap.Store(tmp_path / "out" / "snapshots", legacy=[tmp_path / "worker"], source="txn")
    worker_store = snap.Store(tmp_path / "worker", legacy=[tmp_path / "out" / "snapshots"], source="worker")

    rec = txn_store.write("before_join", _saver, note="txn 侧")
    assert Path(rec["path"]).name == "01_before_join.blend"
    assert txn_store.labels() == ["before_join"]
    seen = worker_store.by_label()
    assert sorted(seen) == ["before_join"]
    assert seen["before_join"]["path"] == rec["path"]
    assert seen["before_join"]["origin_dir"] == str(tmp_path / "out" / "snapshots")

    rec2 = worker_store.write("s2", _saver)
    assert sorted(txn_store.by_label()) == ["before_join", "s2"]
    assert txn_store.resolve("s2")["path"] == rec2["path"]
    # 两边各有一份清单，格式一致
    for d in (tmp_path / "out" / "snapshots", tmp_path / "worker"):
        payload = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
        assert payload["version"] == snap.STORE_VERSION
        assert isinstance(payload["rows"], list)


def test_legacy_txn_dir_without_any_manifest_is_still_listable(snap, tmp_path):
    legacy = tmp_path / "out" / "snapshots"
    _blend(legacy / "before_join.blend")
    _blend(legacy / "snap_20260101_101010.blend")

    store = snap.Store(legacy, source="txn")
    assert store.labels() == ["before_join", "snap_20260101_101010"]
    row = store.resolve("before_join")
    assert row["path"].endswith("before_join.blend")
    assert row["exists"] is True
    assert row["kind"] == "snapshot"
    assert store.resolve("last")["label"] == "snap_20260101_101010"


def test_legacy_worker_index_keeps_the_origin_file(snap, tmp_path):
    d = tmp_path / "dsh-checkpoints"
    _blend(d / "01_s1.blend")
    _blend(d / "02_s2.blend")
    (d / "index.json").write_text(json.dumps([
        {"label": "s1", "path": str(d / "01_s1.blend"), "seq": 1, "objects": 3,
         "created_at": 1700000000, "file": "C:/work/model.blend", "bytes": 12},
        {"label": "s2", "path": str(d / "02_s2.blend"), "seq": 2, "objects": 4,
         "created_at": 1700000060, "file": None, "bytes": 12},
    ]), encoding="utf-8")

    rows = snap.Store(d, source="worker").rows()
    assert [row["label"] for row in rows] == ["s1", "s2"]
    assert rows[0]["file"] == "C:/work/model.blend"
    assert rows[0]["filepath"] == "C:/work/model.blend"   # 两个键同值：txn 读 filepath，worker 读 file
    assert rows[0]["objects"] == 3
    assert rows[0]["t"] == snap.now_text(1700000000)
    assert rows[1]["kind"] == "snapshot" and rows[1]["exists"] is True


# ---------------------------------------------------------------- 标签规则 / 回执兼容

def test_duplicate_label_newest_wins_and_no_file_is_overwritten(snap, tmp_path):
    store = snap.Store(tmp_path / "out" / "snapshots", source="txn")
    first = store.write("iter", _saver)
    second = store.write("iter", lambda path: _blend(path, b"BLENDER-v301"))

    assert Path(first["path"]).name == "01_iter.blend"
    assert Path(second["path"]).name == "02_iter.blend"
    assert Path(first["path"]).read_bytes() == b"BLENDER-v300"   # 老文件没被覆盖
    assert [row["label"] for row in store.rows()] == ["iter", "iter"]   # append-only：历史都在
    assert store.labels() == ["iter"]
    assert store.resolve("iter")["path"] == second["path"]        # 同名以最新为准
    assert store.resolve("last")["path"] == second["path"]


def test_record_carries_both_sides_field_names(snap, tmp_path):
    store = snap.Store(tmp_path / "out" / "snapshots", source="txn")
    rec = store.write("a", _saver, note="hello", objects=7,
                      origin=str(tmp_path / "work" / "model.blend"), auto=True,
                      meta={"unsaved": False})
    # txn 侧旧字段
    assert rec["label"] == "a" and rec["note"] == "hello" and rec["objects"] == 7
    assert rec["filepath"] == str(tmp_path / "work" / "model.blend")
    assert rec["unsaved"] is False and isinstance(rec["ms"], int) and rec["t"]
    # worker 侧旧字段
    assert rec["file"] == str(tmp_path / "work" / "model.blend")
    assert isinstance(rec["created_at"], int) and rec["seq"] == 1
    assert rec["bytes"] == Path(rec["path"]).stat().st_size
    # 新增字段
    assert rec["store"] == "unified"


# ---------------------------------------------------------------- prune 的爆炸半径

def test_prune_only_deletes_its_own_directory(snap, tmp_path):
    own = tmp_path / "out" / "snapshots"
    other = tmp_path / "worker"
    store = snap.Store(own, legacy=[other], source="txn")
    for index in range(3):
        store.write("k%d" % index, _saver)
    keep_me = _blend(other / "05_keep_me.blend")
    manifest_other = other / "manifest.json"
    manifest_other.write_text(json.dumps({"version": 1, "store": "worker", "rows": [
        {"label": "keep_me", "path": str(keep_me), "seq": 5},
    ]}), encoding="utf-8")
    before = manifest_other.read_text(encoding="utf-8")

    res = store.prune(keep=1)

    assert res["removed"] == ["k0", "k1"]
    assert all(Path(path).parent == own for path in res["deleted"])
    assert not (own / "01_k0.blend").exists() and not (own / "02_k1.blend").exists()
    assert (own / "03_k2.blend").exists()
    assert keep_me.exists(), "兼容目录里的旧回退点不许被 prune 掉"
    assert manifest_other.read_text(encoding="utf-8") == before
    assert store.labels() == ["k2", "keep_me"]
    assert json.loads((own / "manifest.json").read_text(encoding="utf-8"))["rows"][0]["label"] == "k2"


def test_prune_on_an_empty_store_does_not_create_directories(snap, tmp_path):
    fresh = tmp_path / "never_used"
    store = snap.Store(fresh, source="txn")
    assert store.prune(keep=5)["removed"] == []
    assert not fresh.exists(), "没有快照时 prune 不该顺手建目录/写清单"


def test_plan_prune_drops_the_oldest_rows_over_the_byte_budget(snap):
    rows = [
        {"label": "a", "path": "p/a.blend", "bytes": 20 * 1024 * 1024, "created_at": 1, "seq": 1},
        {"label": "b", "path": "p/b.blend", "bytes": 20 * 1024 * 1024, "created_at": 2, "seq": 2},
        {"label": "c", "path": "p/c.blend", "bytes": 1 * 1024 * 1024, "created_at": 3, "seq": 3},
    ]
    kept, doomed = snap.plan_prune(rows, keep=3, max_mb=32)
    assert [row["label"] for row in doomed] == ["a"]      # 容量超了：最老的先走
    assert [row["label"] for row in kept] == ["b", "c"]


# ---------------------------------------------------------------- 失败必须结构化

def test_restore_of_unknown_label_and_missing_file_is_structured(snap, tmp_path):
    store = snap.Store(tmp_path / "out" / "snapshots", source="txn")

    row, err = store.resolve_for_restore("nope")
    assert row is None
    assert err["ok"] is False and err["error_code"] == "not_found"
    assert err["error"] == "没有这个快照: nope"      # txn 侧旧文案不变
    assert err["have"] == []

    rec = store.write("gone", _saver)
    Path(rec["path"]).unlink()
    row2, err2 = store.resolve_for_restore("gone")
    assert row2 is None and err2["error_code"] == "file_missing"
    assert err2["error"] == "快照文件不存在: %s" % rec["path"]
    assert err2["record"]["label"] == "gone"

    _, err3 = store.resolve_for_restore("nope", "没有匹配的 checkpoint", "checkpoint 文件已不在磁盘：%s")
    assert err3["error"] == "没有匹配的 checkpoint"   # worker 侧旧文案不变

    broke = snap.open_snapshot(rec, lambda path: (_ for _ in ()).throw(RuntimeError("boom")))
    assert broke["ok"] is False and broke["error_code"] == "open_failed"
    assert "boom" in broke["error"] and broke["path"] == rec["path"]


def test_corrupt_manifest_falls_back_to_scan_and_reports_it(snap, tmp_path):
    d = tmp_path / "out" / "snapshots"
    _blend(d / "03_alive.blend")
    (d / "manifest.json").write_text("{not json", encoding="utf-8")

    store = snap.Store(d, source="txn")
    assert store.labels() == ["alive"]
    kinds = [warn["kind"] for warn in store.warnings]
    assert "manifest_unreadable" in kinds
    assert store.status()["warnings"]


def test_manifest_roundtrip_drops_derived_keys(snap, tmp_path):
    store = snap.Store(tmp_path / "s", source="txn")
    store.write("a", _saver, objects=2)
    payload = json.loads((tmp_path / "s" / "manifest.json").read_text(encoding="utf-8"))
    row = payload["rows"][0]
    assert row["label"] == "a" and row["seq"] == 1
    for key in ("exists", "origin_dir", "source", "store"):
        assert key not in row
    again = store.resolve("a")
    assert again["exists"] is True
    assert not list((tmp_path / "s").glob("manifest.json.tmp*"))


# ---------------------------------------------------------------- txn 侧接线（fake bpy）

class StubBpy:
    """The bpy surface txn's file-level ops touch."""

    def __init__(self) -> None:
        self.saved = []
        self.opened = []
        self.objects = [types.SimpleNamespace(name="Cube"), types.SimpleNamespace(name="Mesh_0")]
        self.data = types.SimpleNamespace(objects=self.objects, filepath="", is_dirty=False)
        self.ops = types.SimpleNamespace(
            wm=types.SimpleNamespace(save_as_mainfile=self._save, open_mainfile=self._open))

    def _save(self, filepath=None, check_existing=False, copy=False):
        path = Path(filepath)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"BLENDER-v300")
        self.saved.append({"filepath": str(filepath), "copy": copy})
        if not copy:
            self.data.filepath = str(filepath)
        return {"FINISHED"}

    def _open(self, filepath=None):
        if not Path(filepath).exists():
            raise RuntimeError("no such file: " + str(filepath))
        self.opened.append(str(filepath))
        self.data.filepath = str(filepath)
        return {"FINISHED"}


@pytest.fixture()
def txn_env(snap, monkeypatch, tmp_path):
    kernel = types.ModuleType("dsh_rt_kernel")
    kernel.dsh_kit = _load("dsh_kit_under_test", KIT)
    kernel.out_dir = str(tmp_path / "out")
    monkeypatch.setitem(sys.modules, "dsh_rt_kernel", kernel)
    stub = StubBpy()
    monkeypatch.setitem(sys.modules, "bpy", stub)
    monkeypatch.setenv("DSH_WORKER_CHECKPOINT_DIR", str(tmp_path / "worker"))
    module = _load("dsh_txn_under_test", TXN)
    return module, stub, tmp_path


def test_txn_loads_the_shared_store_by_file_path(txn_env):
    """KERNEL_BOOTSTRAP 是 exec 注入（没有 __package__），所以存储层必须能按文件路径加载。"""
    module, _stub, _tmp_path = txn_env
    sys.modules.pop("dsh_snapshots", None)
    loaded = module._snapshots()
    assert loaded is sys.modules["dsh_snapshots"]
    assert loaded.MANIFEST_NAME == "manifest.json" and hasattr(loaded, "Store")


def test_txn_snapshot_list_restore_roundtrip(txn_env):
    module, stub, tmp_path = txn_env
    work = tmp_path / "work" / "model.blend"
    _blend(work)
    stub.data.filepath = str(work)
    stub.data.is_dirty = True

    written = json.loads(module.t_snapshot("before_join", note="合并前"))
    assert written["ok"] is True
    assert written["store"] == "unified"
    assert Path(written["snapshot"]["path"]).name == "01_before_join.blend"
    assert written["snapshot"]["filepath"] == str(work)
    assert written["snapshot_dir"] == str(tmp_path / "out" / "snapshots")
    assert written["total"] == 1

    listed = json.loads(module.t_list())
    assert [row["label"] for row in listed["snapshots"]] == ["before_join"]
    assert listed["count"] == 1 and listed["store"] == "unified"
    assert str(tmp_path / "worker") in listed["dirs"]

    stub.data.filepath = str(tmp_path / "other" / "other.blend")
    restored = json.loads(module.t_restore("before_join"))
    assert restored["ok"] is True
    assert restored["wrote_to_original"] is True
    assert Path(restored["target"]) == work
    assert restored["backup"]["label"].startswith("_pre_restore_before_join")
    labels = [row["label"] for row in json.loads(module.t_list())["snapshots"]]
    assert "before_join" in labels
    assert any(label.startswith("_pre_restore_before_join") for label in labels)

    missing = json.loads(module.t_restore("nope"))
    assert missing["ok"] is False and missing["error_code"] == "not_found"
    assert missing["error"] == "没有这个快照: nope"
    assert "before_join" in missing["have"]


def test_txn_prune_leaves_the_worker_directory_alone(txn_env):
    module, stub, tmp_path = txn_env
    for label in ("a", "b", "c"):
        assert json.loads(module.t_snapshot(label))["ok"] is True
    worker_file = _blend(tmp_path / "worker" / "09_night.blend")
    (tmp_path / "worker" / "manifest.json").write_text(json.dumps({"version": 1, "store": "worker", "rows": [
        {"label": "night", "path": str(worker_file), "seq": 9}]}), encoding="utf-8")

    pruned = json.loads(module.t_prune(keep=1))
    assert pruned["ok"] is True
    assert pruned["removed"] == ["a", "b"]
    assert pruned["kept"] == ["c", "night"]
    assert worker_file.exists()
    assert json.loads(module.t_list())["count"] == 2


def test_txn_list_sees_existing_worker_checkpoints(txn_env):
    module, _stub, tmp_path = txn_env
    worker_dir = tmp_path / "worker"
    target = _blend(worker_dir / "07_late_night.blend")
    (worker_dir / "manifest.json").write_text(json.dumps({"version": 1, "store": "worker", "rows": [
        {"label": "late_night", "path": str(target), "seq": 7,
         "file": str(tmp_path / "work" / "model.blend"), "objects": 5}]}), encoding="utf-8")

    listed = json.loads(module.t_list())
    rows = {row["label"]: row for row in listed["snapshots"]}
    assert "late_night" in rows
    assert rows["late_night"]["origin_dir"] == str(worker_dir)
    assert rows["late_night"]["filepath"] == str(tmp_path / "work" / "model.blend")
    assert rows["late_night"]["objects"] == 5
    # 从 txn 侧也能直接还原 worker 存的档（原文件路径按记录回写）
    (tmp_path / "work").mkdir(parents=True, exist_ok=True)
    _blend(tmp_path / "work" / "model.blend")
    restored = json.loads(module.t_restore("late_night"))
    assert restored["ok"] is True
    assert Path(restored["target"]) == tmp_path / "work" / "model.blend"
