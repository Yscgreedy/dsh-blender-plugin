# -*- coding: utf-8 -*-
"""文件级回退点的**唯一**存储层 —— txn.snapshot 与 worker.checkpoint 共用一份实现。

为什么有它：同一个能力原来写了两遍 —— `txn.py` 把快照写到 `<K.out_dir>/snapshots/<label>.blend`
（清单只在内存字典里，进程一换就看不见），`worker.py` 写到 `<frame_dir>/dsh-checkpoints/NN_label.blend`
（清单是 `index.json` 的整栈 list）。两套目录、两套清单、两套 list/prune/查找逻辑，结果就是
"这边存的回退点，那边看不见"。这个模块把它们收敛成一份：一个目录布局、一个清单格式、
一份 list/resolve/prune 实现；两边只是各给自己一个**主目录**（唯一写点）和对方的目录（只读兼容）。

目录布局（一个 store = 一个目录）::

    manifest.json     唯一清单：{"version":1,"store":...,"rows":[...]}，append-only，原子写
    NN_label.blend    新快照文件（seq = 主目录已有最大序号 + 1）
    <label>.blend     兼容：txn <= v5 的命名（只读；能列出、能还原，不再新写）
    index.json        兼容：worker <= 3.3.x 的整栈 list（只读）

标签语义：清单 append-only，**同名 label 以最新一条为准**（resolve 逆序取第一条，list 给全部历史），
`last` / `latest` 取最后一条。旧 txn 是"同名覆盖 dict"，旧 worker 是"同名入栈取最新" ——
两种语义都能映射到这一条规则上，且旧文件一条不丢。

纯路径 + JSON，**不 import bpy**：存盘/载入由调用方以回调注入，所以 Blender 内的 addon 通道、
`blender -b` 的无头 worker、以及 fake-bpy 单测共用同一份代码。

已知边界（如实写在这里，不假装是事务）：
  · 清单没有跨进程锁：GUI 与 worker **同时**往同一个目录写快照时是 last-writer-wins，
    可能丢一条清单记录（旧 index.json 也一样）。文件本身不会互相覆盖（文件名带 seq）。
  · 清单损坏/半截 → read_manifest 返回空 + warnings，list 回执里能看到，目录扫描仍能还原。
  · 旧版本（<= 3.3.1）只认自己那套清单：降级后新写的 manifest.json 不会被旧代码读出来。
"""

import json
import os
import re
import shutil
import sys
import tempfile
import time

STORE_VERSION = 1
MANIFEST_NAME = "manifest.json"
LEGACY_INDEX_NAME = "index.json"
SNAPSHOT_EXT = ".blend"
KIND_SNAPSHOT = "snapshot"

_UNSAFE = re.compile(r"[^A-Za-z0-9_.-]+")
_SEQ_NAME = re.compile(r"^(?P<seq>\d{2,})_(?P<label>.+)$")
# 这些键是**读出来的派生值**，不写进清单（否则下一次读会把旧值当事实）
_VOLATILE = ("exists", "origin_dir", "source", "store", "legacy", "_legacy")


# ---------------------------------------------------------------- 小工具

def now_text(epoch=None):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(epoch if epoch is not None else time.time()))


def safe_name(label, fallback="ck"):
    """**文件名**净化（label 本身保持原样 —— 它是回执里的寻址键，不该被悄悄改写）。"""
    return _UNSAFE.sub("_", str(label or "")).strip("._") or fallback


def abspath(path):
    try:
        return os.path.abspath(str(path)) if path else ""
    except (TypeError, ValueError):
        return ""


def size_of(path):
    try:
        return int(os.path.getsize(path)) if os.path.isfile(path) else None
    except OSError:
        return None


def mtime_of(path):
    try:
        return int(os.path.getmtime(path)) if os.path.isfile(path) else 0
    except OSError:
        return 0


def under(path, directory):
    """path 是否落在目录 directory 里（归一大小写与分隔符）。"""
    p = os.path.normcase(abspath(path))
    d = os.path.normcase(abspath(directory))
    if not p or not d:
        return False
    return p == d or p.startswith(d + os.sep)


def _fill(template, value):
    """把 %s 模板填上值；没有占位符就原样返回（调用方的报错文案保持不变）。"""
    text = str(template or "")
    if "%s" not in text:
        return text
    try:
        return text % (value,)
    except TypeError:
        return text


# ---------------------------------------------------------------- 默认目录

def default_frame_dir():
    """worker 的帧目录默认值 —— 与 worker.py 的 _frame_dir 同口径：--frame-dir → env → 临时目录。"""
    argv = list(sys.argv or [])
    if "--frame-dir" in argv:
        idx = argv.index("--frame-dir")
        if idx + 1 < len(argv):
            return str(argv[idx + 1])
    return str(os.environ.get("DSH_WORKER_FRAME_DIR") or tempfile.gettempdir())


def worker_dir(spec_dir=None, frame_dir=None):
    """worker 侧（blender_run action=worker）的回退点目录。"""
    d = str(spec_dir or os.environ.get("DSH_WORKER_CHECKPOINT_DIR")
            or os.path.join(str(frame_dir or default_frame_dir()), "dsh-checkpoints"))
    return abspath(d)


def txn_dir(out_dir=None):
    """txn 侧（blender_session action=txn）的回退点目录：<out_dir>/snapshots。"""
    base = str(out_dir or os.path.join(os.path.expanduser("~"), "dsh_out"))
    return abspath(os.path.join(base, "snapshots"))


# ---------------------------------------------------------------- 清单读写

def read_manifest(directory, warnings=None):
    """读 manifest.json（损坏 → 结构化告警 + 返回空，由目录扫描兜底，不静默当"没有快照"）。"""
    path = os.path.join(directory, MANIFEST_NAME)
    if not os.path.isfile(path):
        return []
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as exc:
        _warn(warnings, directory, "manifest_unreadable", path, exc)
        return []
    rows = data.get("rows") if isinstance(data, dict) else data
    if not isinstance(rows, list):
        _warn(warnings, directory, "manifest_shape", path, "rows 不是 list")
        return []
    return [row for row in rows if isinstance(row, dict)]


def read_legacy_index(directory, warnings=None):
    """读旧 worker 的 index.json（整栈 list）。只在没有 manifest.json 时用。"""
    path = os.path.join(directory, LEGACY_INDEX_NAME)
    if not os.path.isfile(path):
        return []
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as exc:
        _warn(warnings, directory, "legacy_index_unreadable", path, exc)
        return []
    if not isinstance(data, list):
        _warn(warnings, directory, "legacy_index_shape", path, "index.json 不是 list")
        return []
    return [row for row in data if isinstance(row, dict)]


def _warn(warnings, directory, kind, path, exc):
    if warnings is None:
        return
    text = "%s: %s" % (type(exc).__name__, exc) if isinstance(exc, Exception) else str(exc)
    warnings.append({"dir": directory, "kind": kind, "file": path,
                     "error": text[:240], "fallback": "按目录扫描 + 旧 index.json 恢复"})


def write_manifest(directory, rows, source=KIND_SNAPSHOT):
    """原子写清单（tmp + os.replace）：写一半掉线也不会留下半个 JSON。"""
    os.makedirs(directory, exist_ok=True)
    path = os.path.join(directory, MANIFEST_NAME)
    payload = {"version": STORE_VERSION, "store": str(source or KIND_SNAPSHOT),
               "updated": now_text(),
               "rows": [{k: v for k, v in (row or {}).items() if k not in _VOLATILE}
                        for row in (rows or [])]}
    tmp = "%s.tmp%d" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=1)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)
    return path


# ---------------------------------------------------------------- 行归一化

def label_from_filename(name):
    """文件名 → (label, seq)。NN_label.blend 带序号；<label>.blend 是旧 txn 命名（seq=0）。"""
    stem = os.path.splitext(str(name or ""))[0]
    match = _SEQ_NAME.match(stem)
    if match:
        return match.group("label"), int(match.group("seq"))
    return stem, 0


def kind_of(label, name):
    text = "%s %s" % (label or "", name or "")
    if "pre_revert" in text:
        return "pre_revert_backup"
    if "pre_restore" in text:
        return "pre_restore_backup"
    return KIND_SNAPSHOT


def normalize_row(raw, directory, source=KIND_SNAPSHOT, index=0):
    """把"任何一代"的记录补成统一形状：两边的键都在，缺的从文件名/磁盘补齐。

    旧 txn 记录有 label/path/bytes/ms/objects/note/t/filepath/unsaved；
    旧 worker 记录有 label/path/seq/objects/created_at/file/bytes/kind。
    统一后两者都能被任一方的 restore 与展示代码读懂（`file` 与 `filepath` 同值）。
    """
    row = dict(raw) if isinstance(raw, dict) else {}
    path = abspath(row.get("path"))
    base = os.path.basename(path) if path else ""
    file_label, file_seq = label_from_filename(base) if base else ("", 0)
    label = str(row.get("label") or "").strip() or file_label
    seq = 0
    for cand in (row.get("seq"), file_seq, index + 1):
        try:
            seq = int(cand or 0)
        except (TypeError, ValueError):
            seq = 0
        if seq:
            break
    created = 0
    try:
        created = int(row.get("created_at") or 0)
    except (TypeError, ValueError):
        created = 0
    created = created or mtime_of(path)
    origin = row.get("file") or row.get("filepath") or None
    out = {
        "label": label,
        "path": path,
        "bytes": row.get("bytes", size_of(path)),
        "objects": row.get("objects"),
        "created_at": created,
        "t": str(row.get("t") or now_text(created or None)),
        "seq": seq,
        "file": origin,
        "filepath": str(origin or ""),
        "note": str(row.get("note") or ""),
        "auto": bool(row.get("auto")),
        "kind": str(row.get("kind") or kind_of(label, base)),
        "store": "unified",
        "source": str(source or KIND_SNAPSHOT),
        "origin_dir": directory,
        "exists": bool(path) and os.path.isfile(path),
    }
    for key, value in row.items():
        if key not in out and key not in _VOLATILE:
            out[key] = value
    return out


def sort_key(row):
    return (int(row.get("created_at") or 0), int(row.get("seq") or 0),
            str(row.get("label") or ""), str(row.get("path") or ""))


def rows_for_dir(directory, source=KIND_SNAPSHOT, warnings=None):
    """读一个目录的全部快照：manifest.json → 旧 index.json → 目录扫描（更老的 txn 没清单）。"""
    d = abspath(directory)
    if not d or not os.path.isdir(d):
        return []
    rows, seen = [], set()
    for index, raw in enumerate(read_manifest(d, warnings)):
        row = normalize_row(raw, d, source, index)
        seen.add(row["path"])
        rows.append(row)
    if not rows:
        # 有 manifest 就以 manifest 为准；没有才回落旧 index.json（同一文件不该有两个来源）
        for index, raw in enumerate(read_legacy_index(d, warnings)):
            row = normalize_row(raw, d, source, index)
            if row["path"] and row["path"] in seen:
                continue
            seen.add(row["path"])
            rows.append(row)
    try:
        names = sorted(name for name in os.listdir(d) if name.lower().endswith(SNAPSHOT_EXT))
    except OSError:
        names = []
    for name in names:
        path = abspath(os.path.join(d, name))
        if not path or path in seen or not os.path.isfile(path):
            continue
        seen.add(path)
        rows.append(normalize_row({"path": path}, d, source, len(rows)))
    rows.sort(key=sort_key)
    return rows


def merged_rows(directories, source=KIND_SNAPSHOT, warnings=None):
    rows = []
    for directory in directories or ():
        rows.extend(rows_for_dir(directory, source, warnings))
    rows.sort(key=sort_key)
    return rows


def latest_by_label(rows):
    """同名 label 以**最新一条**为准（rows 已按时间升序，后者覆盖前者）。"""
    out = {}
    for row in rows or ():
        out[str(row.get("label") or "")] = row
    return out


def resolve_row(rows, name):
    """按 label / 绝对路径 / last|latest 找记录；找不到给 None（不猜、不模糊匹配）。"""
    rows = list(rows or ())
    want = str(name or "").strip()
    if not rows:
        return None
    if not want or want.lower() in ("last", "latest"):
        return rows[-1]
    for row in reversed(rows):
        if str(row.get("label") or "") == want:
            return row
    target = os.path.normcase(abspath(want))
    if target:
        for row in reversed(rows):
            if os.path.normcase(abspath(row.get("path"))) == target:
                return row
    return None


def plan_prune(rows, keep=5, max_mb=None):
    """挑出该删的最老条目 → (kept, doomed)。只处理传进来的行（调用方保证是本目录的）。"""
    ordered = sorted(rows or (), key=sort_key)
    drop = max(0, len(ordered) - max(1, int(keep or 1)))
    doomed = list(ordered[:drop])
    live = list(ordered[drop:])
    if max_mb:
        limit = max(16, int(max_mb)) * 1024 * 1024
        total = sum(int(row.get("bytes") or 0) for row in live)
        while live and total > limit:
            victim = live.pop(0)
            total -= int(victim.get("bytes") or 0)
            doomed.append(victim)
    drop_paths = {str(row.get("path") or "") for row in doomed}
    kept = [row for row in ordered if str(row.get("path") or "") not in drop_paths]
    return kept, doomed


def open_snapshot(record, opener):
    """统一载入：失败一律结构化（error_code + 原文），**不**降级成"成功"。"""
    path = str((record or {}).get("path") or "")
    t0 = time.perf_counter()
    try:
        opener(path)
    except Exception as exc:
        return {"ok": False, "error_code": "open_failed",
                "error": "%s: %s" % (type(exc).__name__, exc), "path": path,
                "ms": int((time.perf_counter() - t0) * 1000)}
    return {"ok": True, "path": path, "ms": int((time.perf_counter() - t0) * 1000)}


# ---------------------------------------------------------------- Store

class Store(object):
    """一个**主目录**（唯一写点）+ 若干**兼容目录**（只读）的合并视图。

    txn 侧：primary=<out>/snapshots，legacy=[worker_dir()]；
    worker 侧：primary=<frame>/dsh-checkpoints，legacy=[txn_dir(K.out_dir)]。
    两个 Store 各自写自己，读的时候都看得见对方。
    """

    def __init__(self, primary, legacy=(), source=KIND_SNAPSHOT):
        self.primary = abspath(primary)
        extra = []
        for directory in legacy or ():
            d = abspath(directory)
            if d and d != self.primary and d not in extra:
                extra.append(d)
        self.legacy = extra
        self.source = str(source or KIND_SNAPSHOT)
        self.warnings = []

    # ---- 读

    def dirs(self):
        return [self.primary] + list(self.legacy)

    def primary_rows(self):
        return rows_for_dir(self.primary, self.source, self.warnings)

    def rows(self):
        return merged_rows(self.dirs(), self.source, self.warnings)

    def by_label(self):
        return latest_by_label(self.rows())

    def labels(self):
        return sorted(self.by_label())

    def resolve(self, name):
        return resolve_row(self.rows(), name)

    def resolve_for_restore(self, name, not_found="没有这个快照: %s",
                            file_missing="快照文件不存在: %s", extra=None):
        """查找 + 校验落盘。返回 (记录, 结构化错误)；错误语义两边共用一份。"""
        row = self.resolve(name)
        if row is None:
            err = {"ok": False, "error_code": "not_found", "error": _fill(not_found, name),
                   "have": self.labels()}
            err.update(extra or {})
            return None, err
        path = str(row.get("path") or "")
        if not os.path.isfile(path):
            err = {"ok": False, "error_code": "file_missing", "error": _fill(file_missing, path),
                   "path": path, "record": row}
            err.update(extra or {})
            return None, err
        return row, None

    def status(self):
        return {"store": "unified", "store_version": STORE_VERSION, "primary": self.primary,
                "dirs": self.dirs(), "manifest": os.path.join(self.primary, MANIFEST_NAME),
                "warnings": list(self.warnings)}

    # ---- 写

    def next_seq(self):
        seqs = []
        for row in self.primary_rows():
            try:
                seqs.append(int(row.get("seq") or 0))
            except (TypeError, ValueError):
                seqs.append(0)
        return (max(seqs) if seqs else 0) + 1

    def unique_path(self, name):
        """主目录里不覆盖同名文件：撞了就加 _2/_3（append-only 的落盘侧保证）。"""
        os.makedirs(self.primary, exist_ok=True)
        path = os.path.join(self.primary, name)
        if not os.path.exists(path):
            return path
        stem, ext = os.path.splitext(path)
        index = 2
        while os.path.exists("%s_%d%s" % (stem, index, ext)):
            index += 1
        return "%s_%d%s" % (stem, index, ext)

    def write(self, label, saver, note="", objects=None, origin=None, auto=False,
              kind=KIND_SNAPSHOT, filename=None, meta=None):
        """落一份新快照。`saver(path)` 由调用方注入（bpy.ops.wm.save_as_mainfile(copy=True)）；
        存盘异常**不吞**，抛给调用方转成结构化错误。"""
        os.makedirs(self.primary, exist_ok=True)
        seq = self.next_seq()
        name = filename or ("%02d_%s%s" % (seq, safe_name(label), SNAPSHOT_EXT))
        if not name.lower().endswith(SNAPSHOT_EXT):
            name += SNAPSHOT_EXT
        path = self.unique_path(name)
        t0 = time.perf_counter()
        saver(path)
        ms = int((time.perf_counter() - t0) * 1000)
        row = self._record(label, path, note=note, objects=objects, origin=origin, auto=auto,
                           kind=kind, ms=ms, seq=seq, meta=meta)
        self._append(row)
        return row

    def copy_in(self, src, label, note="", kind="disk_backup", origin=None, objects=None,
                filename=None, meta=None):
        """把**磁盘上的文件**复制进来登记成快照（restore 前的原文件副本）。"""
        os.makedirs(self.primary, exist_ok=True)
        seq = self.next_seq()
        name = filename or ("%02d_%s%s" % (seq, safe_name(label), SNAPSHOT_EXT))
        if not name.lower().endswith(SNAPSHOT_EXT):
            name += SNAPSHOT_EXT
        path = self.unique_path(name)
        shutil.copy2(str(src), path)
        row = self._record(label, path, note=note, objects=objects, origin=origin, auto=True,
                           kind=kind, ms=0, seq=seq, meta=meta)
        self._append(row)
        return row

    def prune(self, keep=5, max_mb=None):
        """只回收**主目录**里的条目（兼容目录一个字节都不动）。"""
        kept, doomed = plan_prune(self.primary_rows(), keep=keep, max_mb=max_mb)
        removed, deleted, skipped = [], [], []
        for row in doomed:
            path = str(row.get("path") or "")
            if path and under(path, self.primary) and os.path.isfile(path):
                try:
                    os.remove(path)
                    deleted.append(path)
                except OSError as exc:
                    skipped.append({"path": path, "error": "%s: %s" % (type(exc).__name__, exc)})
            elif path:
                skipped.append({"path": path, "error": "不在主目录里 —— 不删"})
            removed.append(str(row.get("label") or ""))
        # 空目录上的 prune 不创造副作用：只有真要回收/已有清单时才落盘
        if doomed or os.path.isfile(os.path.join(self.primary, MANIFEST_NAME)):
            write_manifest(self.primary, kept, self.source)
        return {"removed": removed, "deleted": deleted, "skipped": skipped,
                "kept": [str(row.get("label") or "") for row in kept],
                "kept_count": len(kept),
                "total_bytes": sum(int(row.get("bytes") or 0) for row in kept)}

    # ---- 内部

    def _record(self, label, path, note="", objects=None, origin=None, auto=False,
                kind=KIND_SNAPSHOT, ms=None, seq=0, meta=None):
        epoch = int(time.time())
        row = {
            "label": str(label or "").strip(),
            "path": path,
            "bytes": size_of(path),
            "objects": objects,
            "created_at": epoch,
            "t": now_text(epoch),
            "seq": int(seq or 0),
            "file": origin or None,
            "filepath": str(origin or ""),
            "note": str(note or ""),
            "auto": bool(auto),
            "kind": str(kind or KIND_SNAPSHOT),
            "store": "unified",
            "source": self.source,
            "origin_dir": self.primary,
            "exists": os.path.isfile(path),
        }
        if ms is not None:
            row["ms"] = int(ms)
        row.update(meta or {})
        if not row["label"]:
            row["label"] = os.path.splitext(os.path.basename(path))[0]
        return row

    def _append(self, row):
        # primary_rows() 会把"已在磁盘但没进清单"的文件也扫出来 —— 本次新写的那个就在里面，
        # 先按路径剔掉再追加，否则同一份快照会被登记两次。
        path = str(row.get("path") or "")
        rows = [item for item in self.primary_rows() if str(item.get("path") or "") != path]
        rows.append(row)
        rows.sort(key=sort_key)
        write_manifest(self.primary, rows, self.source)
        return row
