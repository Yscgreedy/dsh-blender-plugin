# -*- coding: utf-8 -*-
"""shell_ops 端口 —— geometry 的 5 个 shape_* 壳层 → assembly vehicle 的 provider 端口倒置。

背景：shapegen 的 shape_sections/loft/fit/regions/panels 实现都在 assembly 的 vehicle_impl
（逐列/逐行量轮廓、按站表放样、折线族拟合、按区间分块、按缝分件 —— 与"车"无关，只是先在那边落地）。
消费侧以前按内核属性名直接取 vehicle 的**私有 API**：那条跨域依赖藏在字符串里，import 图看不见。
倒置后 geometry 只认端口名 shell_ops，提供方（vehicle）在自己模块尾部 register_port 登记。

本文件钉七件事：
  a  没注册 shell_ops ⇒ 5 个 op 全部 fail-closed（点名端口 + 保留旧补救文案），且一次都不碰 bpy
  b  注册 fake 端口 ⇒ 收到 {"op","args"} 原样；回执补 layer（shape/measure|loft|fit|regions|panels）
  c  端口回执是 JSON 文本（提供方的真实形态）⇒ 同样解析并补 layer
  d  ok:false 回执原样透出；端口抛错 / 回执不是对象 ⇒ 折叠成同形 ok:false（不静默 pass、不编回执）
  e  源码静态：geometry 全域不再点名 vehicle 的私有 API；shapegen 的 5 个 op 只走 _shell
  f  两端对接：真提供方 _port_shell + 真消费方 _shell 在同一条 payload 形状上跑通
     （只把 vehicle_dispatch 换成记录器，不碰几何）
  g  提供方端口面不扩散：只收 5 个壳层子 op，payload / args 形状不对一律 fail-closed

加载方式沿用仓库现有做法（见 test_ports_inversion.py）：真 kit.py 执行进
types.ModuleType("dsh_rt_kernel")；shapegen 是单文件模块，用 spec_from_file_location 直接加载；
vehicle_impl 用 __path__ 指向实现目录的隔离包名导入（不执行它的 __init__.py，免得把整个域拖进来）。
"""
from __future__ import annotations

import contextlib
import importlib
import importlib.util
import json
import sys
import types
from pathlib import Path

import pytest

from bpy_stub import install as install_bpy_stub

ROOT = Path(__file__).resolve().parents[3]
RUNTIME_PY = ROOT / "runtime" / "py"
KIT_FILE = RUNTIME_PY / "core" / "kit.py"
SHAPEGEN_FILE = RUNTIME_PY / "geometry" / "shapegen.py"
VEHICLE_IMPL_DIR = RUNTIME_PY / "assembly" / "vehicle_impl"

SHELL_PORT = "shell_ops"

# (端口收到 op 名, shapegen 入口, 回执 layer)
CASES = (
    ("sections", "shape_sections", "shape/measure"),
    ("loft", "shape_loft", "shape/loft"),
    ("fit", "shape_fit", "shape/fit"),
    ("regions", "shape_regions", "shape/regions"),
    ("panels", "shape_panels", "shape/panels"),
)


class _ExplodingBpy(types.ModuleType):
    """bpy 探针：任何属性访问立即失败 —— 拿它证明"这条路径根本没碰 bpy"。"""

    def __getattr__(self, name):
        raise AssertionError("不该触碰 bpy.%s" % name)


def _boot_kernel():
    """执行真 kit.py 到空的模块字典里，返回装着 dsh_kit 的内核模块。"""
    kernel = types.ModuleType("dsh_rt_kernel")
    sys.modules["dsh_rt_kernel"] = kernel
    with open(KIT_FILE, encoding="utf-8") as fh:
        exec(compile(fh.read(), str(KIT_FILE), "exec"), {})
    return kernel


def _load_file_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def kernel():
    saved = {name: sys.modules.get(name) for name in ("bpy", "dsh_rt_kernel")}
    # fail-closed 分支不该碰 bpy（shapegen 只在 shape_revolve/selftest 里 import bpy）：
    # 装成炸弹模块，谁碰谁炸。
    sys.modules["bpy"] = _ExplodingBpy("bpy")
    kernel = _boot_kernel()
    try:
        yield kernel
    finally:
        for name in [n for n in sys.modules if n.startswith("_dsh_test_")]:
            del sys.modules[name]
        sys.modules.pop("_dsh_test_shapegen", None)
        for name, value in saved.items():
            if value is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = value


@pytest.fixture(scope="module")
def shapegen(kernel):
    return _load_file_module("_dsh_test_shapegen", SHAPEGEN_FILE)


@pytest.fixture
def ports(kernel):
    """每个用例一张干净的端口表：结束后还原本用例之外已登记的端口，不串味。"""
    saved = dict(getattr(kernel, "dsh_ports", {}) or {})
    yield kernel.dsh_kit
    reg = getattr(kernel, "dsh_ports", None)
    if isinstance(reg, dict):
        reg.clear()
        reg.update(saved)


@contextlib.contextmanager
def _provider_runtime():
    """独立 boot：真 bpy stub + bmesh 占位 + 新 kernel + 隔离包加载 vehicle_impl/api.py。

    module 级 fixture 装的是"碰 bpy 就炸"的探针；提供方 top-level 导入 bpy/bmesh，所以这里自带
    一套真 stub。退出时把 sys.modules 恢复原状（含 bpy.* / bmesh / 隔离包 / 内核）。
    隔离包只设 __path__ 不跑 __init__.py：单测只钉 api.py 的端口接线，不拖整个域。
    """
    prefixes = ("bpy", "bmesh", "_dsh_test_veh")
    saved = {}
    for name in list(sys.modules):
        if name in prefixes or any(name.startswith(p + ".") for p in prefixes) or name == "dsh_rt_kernel":
            saved[name] = sys.modules.pop(name)
    try:
        install_bpy_stub()
        sys.modules.setdefault("bmesh", types.ModuleType("bmesh"))  # vehicle_impl 顶层 import bmesh（仅函数内用）
        kernel = _boot_kernel()
        pkg = types.ModuleType("_dsh_test_veh")
        pkg.__path__ = [str(VEHICLE_IMPL_DIR)]
        sys.modules["_dsh_test_veh"] = pkg
        mod = importlib.import_module("_dsh_test_veh.api")
        yield kernel, mod
    finally:
        for name in list(sys.modules):
            if name in prefixes or any(name.startswith(p + ".") for p in prefixes) or name == "dsh_rt_kernel":
                del sys.modules[name]
        sys.modules.update(saved)


# ────────────────────────────── a：未注册端口 = fail-closed，且不碰 bpy


def test_a_shape_shell_ops_fail_closed_without_port(shapegen, ports):
    assert ports.port_available(SHELL_PORT) is False
    for op, fn_name, _layer in CASES:
        payload = json.loads(getattr(shapegen, fn_name)(stations=8))
        assert payload["ok"] is False, fn_name
        assert payload["op"] == op and payload["port"] == SHELL_PORT
        assert "shell_ops 端口不存在" in payload["error"]
        assert "preload 里加 vehicle" in payload["error"], "补救文案要与旧行为一致（用户按这句加 preload）"
        assert "提供方" in payload["hint"]
    # bpy 是炸弹模块（module fixture）：走到这里没炸 = 这条路径一个 bpy 属性都没读
    assert isinstance(sys.modules["bpy"], _ExplodingBpy)


# ────────────────────────────── b：注册 fake 端口后调用 + layer 回填


def test_b_shape_ops_call_port_with_op_and_args(shapegen, ports):
    seen = []

    def fake_shell(payload):
        seen.append(payload)
        return {"ok": True, "object": "SHELL", "vertices": 6}

    ports.register_port(SHELL_PORT, fake_shell, 7)
    for op, fn_name, layer in CASES:
        seen.clear()
        want = {"stations": 12} | ({"family": "polyline"} if op == "fit" else {})
        payload = json.loads(getattr(shapegen, fn_name)(stations=12))
        assert seen == [{"op": op, "args": want}], "端口要收到原样的 {op, args}"
        assert payload["ok"] is True
        assert payload["object"] == "SHELL" and payload["vertices"] == 6, "回执要原样透出"
        assert payload["layer"] == layer
    assert ports.port_info(SHELL_PORT)["version"] == 7


def test_b_shape_fit_keeps_polyline_default(shapegen, ports):
    seen = []
    ports.register_port(SHELL_PORT, lambda payload: seen.append(payload) or {"ok": True}, 1)
    json.loads(shapegen.shape_fit(stations=3, family="arc"))
    json.loads(shapegen.shape_fit(stations=3))
    assert [p["args"]["family"] for p in seen] == ["arc", "polyline"], "fit 的默认 family 要在消费侧补上"


def test_b_shape_op_passes_port_failure_through(shapegen, ports):
    ports.register_port(SHELL_PORT, lambda payload: {"ok": False, "error": "站表为空"}, 1)
    payload = json.loads(shapegen.shape_loft())
    assert payload["ok"] is False
    assert payload["error"] == "站表为空", "端口判失败就判失败，不许改写成 ok"
    assert payload["layer"] == "shape/loft"


# ────────────────────────────── c：端口回执是 JSON 文本（提供方的真实形态）


def test_c_port_json_text_receipt_is_parsed(shapegen, ports):
    ports.register_port(SHELL_PORT, lambda payload: json.dumps({"ok": True, "sections": 3}), 1)
    payload = json.loads(shapegen.shape_sections())
    assert payload["ok"] is True and payload["sections"] == 3
    assert payload["layer"] == "shape/measure", "消费方补的 layer 覆盖端口自带的同名键"


# ────────────────────────────── d：异常 / 非对象回执都折叠成同形 ok:false


def test_d_port_exception_collapses_to_failed_receipt(shapegen, ports):
    def boom(payload):
        raise RuntimeError("disk full")

    ports.register_port(SHELL_PORT, boom, 1)
    payload = json.loads(shapegen.shape_sections())
    assert payload["ok"] is False and payload["op"] == "sections" and payload["port"] == SHELL_PORT
    assert payload["error"].startswith("shell_ops 调用失败：RuntimeError: disk full")
    assert "layer" not in payload, "失败回执不补 layer（不假装跑过）"


def test_d_port_non_dict_receipt_is_rejected(shapegen, ports):
    ports.register_port(SHELL_PORT, lambda payload: ["not", "a", "receipt"], 1)
    payload = json.loads(shapegen.shape_loft())
    assert payload["ok"] is False
    assert "回执不是对象" in payload["error"] and "list" in payload["error"]


# ────────────────────────────── e：源码静态锚


def test_e_geometry_never_names_vehicle_private_api():
    # 拼接构造，避免本文件自己命中同一规则（仓库现有做法）
    forbidden = ("dsh_" + "vehicle_api", 'api_name("vehicle")', "api_name('vehicle')")
    offenders = []
    for path in sorted((RUNTIME_PY / "geometry").rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        src = path.read_text(encoding="utf-8")
        for needle in forbidden:
            if needle in src:
                offenders.append("%s: %s" % (path.relative_to(RUNTIME_PY).as_posix(), needle))
    assert offenders == [], "geometry 仍点名 vehicle 的私有 API：%s" % offenders


def test_e_shapegen_delegates_every_shell_op_to_the_port():
    src = SHAPEGEN_FILE.read_text(encoding="utf-8")
    assert 'SHELL_PORT = "shell_ops"' in src
    assert "_KIT.port_available(SHELL_PORT)" in src
    assert '_KIT.call_port(SHELL_PORT, {"op": op, "args": dict(kw or {})})' in src
    for op, fn_name, layer in CASES:
        tail = 'return _shell("%s", kw, "%s")' % (op, layer)
        assert tail in src, "%s 必须仍走 _shell（否则端口绕开一个 op）: %s" % (fn_name, tail)


def test_e_provider_registers_shell_ops_port():
    src = (VEHICLE_IMPL_DIR / "api.py").read_text(encoding="utf-8")
    assert "def _port_shell(" in src
    assert 'register_port("shell_ops", _port_shell, VEHICLE_VERSION)' in src
    assert 'SHELL_PORT_OPS = ("sections", "loft", "fit", "regions", "panels")' in src
    # 旧 API 保留：e2e upstream 与宿主仍按名字取 K.dsh_vehicle_api
    assert "_K.dsh_vehicle_api = _DshApi(" in src


# ────────────────────────────── f：两端对接（真端口 + 真消费方）


def test_f_consumer_and_provider_agree_on_payload(shapegen):
    with _provider_runtime() as (kernel, veh):
        info = kernel.dsh_kit.port_info(SHELL_PORT) or {}
        assert info.get("version") == veh.VEHICLE_VERSION, "端口版本跟着提供方模块版本走"
        assert info.get("owner") == "_dsh_test_veh.api"
        seen = []

        def fake_dispatch(op, args_json):
            seen.append((op, args_json))
            return json.dumps({"ok": True, "op": op, "arguments": json.loads(args_json)})

        veh.vehicle_dispatch = fake_dispatch      # 只换掉几何执行，端口两侧全真
        payload = json.loads(shapegen.shape_sections(stations=8, ref="a.png"))
        assert payload["ok"] is True
        assert payload["layer"] == "shape/measure"
        assert seen == [("sections", '{"stations": 8, "ref": "a.png"}')], "payload 形状两端要对得上"
        assert payload["arguments"] == {"stations": 8, "ref": "a.png"}


def test_f_consumer_works_when_only_the_port_exists(shapegen):
    """只有端口、内核里没有 dsh_vehicle_api ⇒ shape_* 照样跑通（不再按 API 名取实现）。"""
    with _provider_runtime() as (kernel, veh):
        assert kernel.dsh_vehicle_api is not None, "旧 API 仍在（兼容上游按名字取用）"
        kernel.dsh_vehicle_api = None              # 把旧 API 拿掉：消费侧不该依赖它
        veh.vehicle_dispatch = lambda op, args: json.dumps({"ok": True, "op": op})
        payload = json.loads(shapegen.shape_regions(parts=[1, 2]))
        assert payload["ok"] is True and payload["layer"] == "shape/regions"


# ────────────────────────────── g：提供方端口面不扩散


def test_g_provider_port_guards_its_surface():
    with _provider_runtime() as (kernel, veh):
        kit = kernel.dsh_kit
        out = kit.call_port(SHELL_PORT, {"op": "spec", "args": {}})
        assert out["ok"] is False
        assert out["ops"] == ["sections", "loft", "fit", "regions", "panels"]
        assert "只提供" in out["error"], "vehicle 的其他 op 不该从 shell_ops 走"

        bad_payload = kit.call_port(SHELL_PORT, "{not json")
        assert bad_payload["ok"] is False and "payload" in bad_payload["error"]

        bad_args = kit.call_port(SHELL_PORT, {"op": "sections", "args": 5})
        assert bad_args["ok"] is False and "args" in bad_args["error"]

        seen = []
        veh.vehicle_dispatch = lambda op, args: seen.append((op, args)) or json.dumps({"ok": True})
        kit.call_port(SHELL_PORT, json.dumps({"op": "panels", "args": '{"thickness": 2}'}))
        kit.call_port(SHELL_PORT, {"op": "regions"})
        assert seen == [("panels", '{"thickness": 2}'), ("regions", "{}")], "JSON 文本 payload / 空 args 都要收"
