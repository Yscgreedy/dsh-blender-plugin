# -*- coding: utf-8 -*-
"""Session 级源码缓存：一次遍历、一次解析、多个静态契约文件共用。

为什么要有这个文件
------------------
`tests/unit/python` 里有四个文件各自 `rglob("*.py")` + `ast.parse()` 同一片
源码树（`runtime/py` 约 204 个文件，cold 解析约 0.85s）：

  * `test_api_names.py`            —— 2 次（每条用例各扫一遍）
  * `test_kernel_boot.py`          —— 2 次（内核名唯一性 + sys.modules 读取）
  * `test_runtime_layout.py`       —— 2 次（import 图 + 顶层副作用）
  * `test_import_smoke.py`         —— 1 次全仓编译

同一棵树在一次会话里被读/解析 5~6 遍，全是重复开销。这里把它收敛成
session 级的 `SourceTree`：目录只走一次、文本只读一次、AST 只解析一次。

边界
----
* 本文件只做缓存与遍历，**不含任何断言**；判定语义仍留在各自的测试文件里。
* 剪枝（`is_vendored`）只剔除第三方与生成物目录：`runtime/ext/venv`、
  任意 `**/site-packages`、`**/node_modules`、`__pycache__`、`.git` 等。
  仓库自有目录（`runtime/py`、`extension/dsh_blender_bridge`、`tests`）
  一个文件都不受影响，因此各测试扫描到的集合与剪枝前逐条相同。
* 缓存的生命周期 = 一次 pytest 会话。测试不改写源码；如某个用例需要"磁盘
  现在是什么样"，它应当自己 `open()`（如 `test_runtime_layout` 里读
  `paths.ts` 之外的 `os.path.isfile` 判定仍走真实文件系统）。
"""

from __future__ import annotations

import ast
import os
from pathlib import Path
from typing import Dict, List

import pytest

#: 仓库根（tests/unit/python/conftest.py -> 上三级）。
ROOT = Path(__file__).resolve().parents[3]

#: 第三方 / VCS / 生成物目录名（小写比较）。这些目录下的 .py 不属于本仓库源码。
VENDORED_NAMES = frozenset(
    {
        "__pycache__",
        "site-packages",
        "node_modules",
        ".git",
        ".hg",
        ".svn",
        ".venv",
        "venv",
        ".tox",
        ".nox",
        ".mypy_cache",
        ".pytest_cache",
        ".ruff_cache",
        ".eggs",
    }
)

#: 虚拟环境里 Python 自带库的目录名；只在 venv 祖先下剪枝（裸 `lib/` 不剪，
#: 否则可能把仓库自己的 `lib/` 目录一起删掉）。
VENV_ANCESTORS = frozenset({".venv", "venv"})


def is_vendored(path: Path | str) -> bool:
    """该路径是否位于第三方 / 生成物目录内（据此剪枝，不进入遍历）。"""
    parts = Path(path).parts
    lowered = [part.lower() for part in parts]
    for index, name in enumerate(lowered):
        if name in VENDORED_NAMES:
            return True
        if name == "lib" and any(ancestor in VENV_ANCESTORS for ancestor in lowered[:index]):
            return True
    return False


class SourceTree:
    """一次会话内复用的源码索引：目录列表、文本、AST 都按路径缓存。"""

    def __init__(self, root: Path) -> None:
        self.root = Path(root)
        self._listing: Dict[Path, List[Path]] = {}
        self._sources: Dict[Path, str] = {}
        self._trees: Dict[Path, ast.Module] = {}

    # ── 遍历 ─────────────────────────────────────────────────────────────
    def files(self, base: Path | str) -> List[Path]:
        """`base` 下所有 .py（跳过 vendored 目录），按绝对路径排序。"""
        base = self._absolute(base)
        cached = self._listing.get(base)
        if cached is None:
            cached = self._walk(base)
            self._listing[base] = cached
        return list(cached)

    def _walk(self, base: Path) -> List[Path]:
        found: List[Path] = []
        for dirpath, dirnames, filenames in os.walk(base):
            keep = []
            for name in dirnames:
                child = Path(dirpath) / name
                if not is_vendored(child.relative_to(self.root) if child.is_relative_to(self.root) else child):
                    keep.append(name)
            dirnames[:] = sorted(keep)
            for name in sorted(filenames):
                if name.endswith(".py"):
                    found.append(Path(dirpath) / name)
        found.sort()
        return found

    # ── 内容 ─────────────────────────────────────────────────────────────
    def source(self, path: Path | str) -> str:
        path = self._absolute(path)
        text = self._sources.get(path)
        if text is None:
            text = path.read_text(encoding="utf-8")
            self._sources[path] = text
        return text

    def tree(self, path: Path | str) -> ast.Module:
        path = self._absolute(path)
        parsed = self._trees.get(path)
        if parsed is None:
            parsed = ast.parse(self.source(path))
            self._trees[path] = parsed
        return parsed

    def rel(self, path: Path | str) -> str:
        return self._absolute(path).relative_to(self.root).as_posix()

    def _absolute(self, path: Path | str) -> Path:
        candidate = Path(path)
        if not candidate.is_absolute():
            candidate = self.root / candidate
        return candidate


_SESSION_TREE: SourceTree | None = None


def get_source_tree() -> SourceTree:
    """进程内共享的 SourceTree（fixture 与直接调用都拿同一个实例）。"""
    global _SESSION_TREE
    if _SESSION_TREE is None:
        _SESSION_TREE = SourceTree(ROOT)
    return _SESSION_TREE


@pytest.fixture(scope="session")
def source_tree() -> SourceTree:
    """整个会话共用的源码索引；同一份 AST 不会解析第二遍。"""
    return get_source_tree()
