# -*- coding: utf-8 -*-
"""The kernel bootstrap has exactly one implementation.

Before this wave, 21 modules each carried the same three lines
(`K = sys.modules.get(...)` -> `getattr(K, "dsh_kit", None)` -> whatever their
author decided to do when it was None). The copies had already drifted: some
returned None and let the caller AttributeError hundreds of lines later, some
raised their own RuntimeError, generator/sculpt even fabricated a minimal kit.
Nothing told the reader how to fix the injection.

Now `runtime/py/core/kernel_boot.py` owns the lookup and the fix text, kit.py
loads it once and registers it as `sys.modules["dsh_kernel_boot"]` (runtime
modules are exec'd into their own namespace, so sys.modules is the only shared
channel), and every other module calls `require_kit()` / `kernel_or_none()`.

Pinned here:
  a  require_kit returns the very object kit installed (identity, not a copy)
  b  require_kit without an injection raises a structured error that carries an
     actionable fix, and it is a RuntimeError subclass (old call sites keep working)
  c  kernel_or_none returns None instead of raising (worker / offline bootstrap)
  d  ensure_kernel creates + registers the kernel module for standalone paths
  e  static: the kernel module name appears in exactly two files, so a second
     hand-rolled lookup cannot grow back anywhere under runtime/py
  f  DEPS covers runtime/py/modules.json exactly, and a module that calls
     require_kit / kernel_or_none declares the matching capability
"""
import ast
import json
import sys
import types
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
PY = ROOT / "runtime" / "py"
KIT_FILE = PY / "core" / "kit.py"
BOOT_FILE = PY / "core" / "kernel_boot.py"
KERNEL = "dsh_rt_kernel"

#: 允许出现内核模块名的两个文件：一个装着唯一的取法，一个是把它装进去的引导件。
BOOTSTRAP_FILES = {"runtime/py/core/kernel_boot.py", "runtime/py/core/kit.py"}


def _boot_kernel():
    """真 kit.py 执行进一个空的内核模块 —— 与其它用例同一条加载口径。"""
    kernel = types.ModuleType(KERNEL)
    sys.modules[KERNEL] = kernel
    with open(KIT_FILE, encoding="utf-8") as fh:
        exec(compile(fh.read(), str(KIT_FILE), "exec"), {})
    return kernel


@pytest.fixture(scope="module", autouse=True)
def booted():
    saved = sys.modules.get(KERNEL)
    saved_boot = sys.modules.get("dsh_kernel_boot")
    boot = _boot_kernel()
    try:
        yield boot
    finally:
        for name, value in ((KERNEL, saved), ("dsh_kernel_boot", saved_boot)):
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


def kernel_boot():
    import importlib

    return importlib.import_module("dsh_kernel_boot")


# ────────────────────────────── a / b / c / d：取用语义


def test_require_kit_returns_the_injected_kit(booted):
    mod = kernel_boot()
    assert mod.require_kit("probe") is booted.dsh_kit
    # 注册方式：kit 装载后必须有别名，且挂在 K 上（排查时看得见）
    assert sys.modules["dsh_kernel_boot"] is mod
    assert booted.kernel_boot is mod


def test_require_kit_raises_structured_error_when_nothing_is_injected():
    mod = kernel_boot()
    saved = sys.modules.pop(KERNEL, None)
    try:
        with pytest.raises(mod.KernelNotInjected) as excinfo:
            mod.require_kit("geometry.geo")
    finally:
        if saved is not None:
            sys.modules[KERNEL] = saved
    err = excinfo.value
    assert isinstance(err, RuntimeError)          # 老调用点按 RuntimeError 兜的，语义不变
    assert err.code == "kernel_not_injected"
    assert err.module == "geometry.geo"
    assert err.fix and err.fix in str(err)         # 错误里必须带可执行的 fix
    assert "boot" in err.fix
    assert err.as_dict()["ok"] is False


def test_require_kit_rejects_a_bare_kernel_without_kit(booted):
    """内核在、kit 不在：也必须是结构化错误，而不是让调用方 AttributeError。"""
    mod = kernel_boot()
    saved = booted.dsh_kit
    del booted.dsh_kit
    try:
        with pytest.raises(mod.KernelNotInjected):
            mod.require_kit("render.view")
    finally:
        booted.dsh_kit = saved


def test_kernel_or_none_returns_none_without_a_host():
    mod = kernel_boot()
    saved = sys.modules.pop(KERNEL, None)
    try:
        assert mod.kernel_or_none() is None
        assert mod.ensure_kernel(create=False) is None
    finally:
        if saved is not None:
            sys.modules[KERNEL] = saved


def test_ensure_kernel_creates_and_registers_the_module():
    mod = kernel_boot()
    saved = sys.modules.pop(KERNEL, None)
    try:
        made = mod.ensure_kernel()
        assert made is not None and sys.modules[KERNEL] is made
    finally:
        if saved is not None:
            sys.modules[KERNEL] = saved


# ────────────────────────────── e：静态唯一性


def _py_files():
    for path in sorted(PY.rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        yield path


def _source_hits_kernel_name(path):
    """内核模块名出现在字符串常量里（或任何标识符里）就算一处复制。"""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and KERNEL in node.value:
            return node.lineno
        if isinstance(node, ast.Name) and KERNEL in node.id:
            return node.lineno
        if isinstance(node, ast.Attribute) and KERNEL in node.attr:
            return node.lineno
    return None


def test_kernel_module_name_lives_in_exactly_two_files():
    offenders = {}
    for path in _py_files():
        rel = path.relative_to(ROOT).as_posix()
        line = _source_hits_kernel_name(path)
        if line is not None and rel not in BOOTSTRAP_FILES:
            offenders[rel] = line
    assert offenders == {}, "内核取法只能有一处（kernel_boot.py）：%r" % offenders


def test_no_module_rolls_its_own_sys_modules_lookup():
    """更细的一条：除了引导件，谁也不许读 sys.modules 里的内核条目。"""
    bad = []
    for path in _py_files():
        rel = path.relative_to(ROOT).as_posix()
        if rel in BOOTSTRAP_FILES:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            if not (isinstance(func, ast.Attribute) and func.attr in {"get", "setdefault", "pop"}):
                continue
            if not (isinstance(func.value, ast.Attribute) and func.value.attr == "modules"):
                continue
            args = [a.value for a in node.args if isinstance(a, ast.Constant)]
            if any(isinstance(a, str) and a == KERNEL for a in args):
                bad.append("%s:%s" % (rel, node.lineno))
    assert bad == [], bad


# ────────────────────────────── f：DEPS 与清单对齐


def _manifest():
    with open(PY / "modules.json", encoding="utf-8") as fh:
        return json.load(fh)


def _module_sources(name, domain):
    """模块自己的文件 + 它的 <name>_impl 包（facade 只是转发，能力声明写在实现里）。"""
    parts = [(PY / domain / (name + ".py")).read_text(encoding="utf-8")]
    impl = PY / domain / (name + "_impl")
    if impl.is_dir():
        for sub in sorted(impl.rglob("*.py")):
            parts.append(sub.read_text(encoding="utf-8"))
    return chr(10).join(parts)


def test_deps_covers_every_registered_module():
    deps = kernel_boot().DEPS
    modules = _manifest()["modules"]
    assert sorted(deps) == sorted(modules), (
        "DEPS 与 modules.json 必须一一对应；多出 %r，缺少 %r"
        % (sorted(set(deps) - set(modules)), sorted(set(modules) - set(deps)))
    )


def test_deps_values_use_the_declared_vocabulary():
    mod = kernel_boot()
    vocabulary = set(mod.CAPABILITIES)
    for name, caps in mod.DEPS.items():
        assert isinstance(caps, tuple), name
        assert set(caps) <= vocabulary, (name, caps)


def test_deps_declares_what_the_source_actually_asks_for():
    mod = kernel_boot()
    modules = _manifest()["modules"]
    missing = []
    for name, domain in modules.items():
        if name == "kernel_boot":
            continue
        src = _module_sources(name, domain)
        caps = set(mod.DEPS[name])
        if "require_kit(" in src and "kit" not in caps:
            missing.append((name, "kit"))
        if ("kernel_or_none" in src or "ensure_kernel(" in src) and "kernel" not in caps:
            missing.append((name, "kernel"))
    assert missing == [], missing


def test_bootstrap_files_are_the_only_kernel_readers():
    """kernel_boot.py 自身的实现约束：取法只有 kernel_or_none 一处读 sys.modules。"""
    source = BOOT_FILE.read_text(encoding="utf-8")
    assert source.count("sys.modules.get(KERNEL_MODULE)") == 1
    assert "def require_kit" in source and "def kernel_or_none" in source and "def ensure_kernel" in source
