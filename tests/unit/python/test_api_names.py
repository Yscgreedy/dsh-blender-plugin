"""API 名收口门：`api_name("<key>")` / `_api_name("<key>")` 的常量实参必须来自 kit.API_NAMES。

背景（AXIOMATIC-AUDIT.md §4.4）：跨域耦合的 12 处字符串调用写在实参里，导入图和 AST grep
都看不见。本测试把这张表变成唯一入口：
- 表里的每个键都是恒等映射 `dsh_<key>_api`（出现别名时先改这里，再改调用点）；
- 未知键 fail-closed（KeyError）；
- 全仓 `api_name(...)` 的常量实参必须是表里的键。

注意：不扫裸 `api(...)` —— 各模块自己的 `api(sub)` 是子命令派发，不是内核 API 名。
"""

from __future__ import annotations

import ast
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
PY_ROOT = ROOT / "runtime" / "py"
KIT = PY_ROOT / "core" / "kit.py"

sys.path.insert(0, str(ROOT))


def _kit_namespace():
    """执行真 kit.py，拿到 API_NAMES / api_name（不依赖 bpy）。"""
    import types

    saved = sys.modules.get("dsh_rt_kernel")
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules["dsh_rt_kernel"] = kernel
    ns: dict = {}
    exec(compile(KIT.read_text(encoding="utf-8"), str(KIT), "exec"), ns)
    kit = ns.get("dsh_kit") or getattr(kernel, "dsh_kit", None)
    names = ns.get("API_NAMES") or getattr(kit, "API_NAMES", None)
    api_name = ns.get("api_name") or getattr(kit, "api_name", None)
    if saved is not None:
        sys.modules["dsh_rt_kernel"] = saved
    return names, api_name


API_NAMES, API_NAME = _kit_namespace()

NAMES = ("api_name", "_api_name")


def _scan_name_calls() -> list[tuple[str, int, str]]:
    hits: list[tuple[str, int, str]] = []
    for path in sorted(PY_ROOT.rglob("*.py")):
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except SyntaxError:  # pragma: no cover - import smoke test covers this
            continue
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            name = getattr(func, "id", None) or getattr(func, "attr", None)
            if name not in NAMES or not node.args:
                continue
            first = node.args[0]
            if isinstance(first, ast.Constant) and isinstance(first.value, str):
                hits.append((str(path.relative_to(ROOT)), node.lineno, first.value))
    return hits


def test_api_names_exist_and_are_identity_mappings() -> None:
    assert API_NAMES, "kit.py 必须定义 API_NAMES"
    assert API_NAME is not None, "kit.py 必须定义 api_name()"
    bad = [f"{k} -> {v}" for k, v in API_NAMES.items() if v != "dsh_%s_api" % k]
    assert not bad, "API_NAMES 目前是恒等映射；出现别名时先在这里显式登记：" + ", ".join(bad)


def test_unknown_name_fails_closed() -> None:
    with pytest.raises(KeyError):
        API_NAME("definitely_not_a_module")


def test_every_api_name_call_uses_a_declared_key() -> None:
    bad = [
        f"{path}:{line} api_name({value!r})"
        for path, line, value in _scan_name_calls()
        if value not in API_NAMES
    ]
    assert not bad, "未登记的 api_name() 实参：\n" + "\n".join(bad)


def test_scan_actually_sees_calls() -> None:
    # 防"扫描器失效却静默通过"：改动后的调用点必须能被扫到。
    assert _scan_name_calls(), "扫描器没有发现任何 api_name(...) 调用，说明规则已失效"
