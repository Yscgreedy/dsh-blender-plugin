# -*- coding: utf-8 -*-
"""自定义视角捕获与宿主集成 public facade。

公开契约不变：headless preload、injectModule 与 K.dsh_view_api 仍从本文件进入，
实现已拆到 runtime/py/render/view_impl/，消掉单文件行预算豁免。
"""
import importlib
import os
import sys

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

_impl = importlib.import_module("runtime.py._facade").load_impl("render", "view")
for _name in getattr(_impl, "__all__", ()):
    globals()[_name] = getattr(_impl, _name)
del _name
if hasattr(_impl, "register_view_api"):
    _impl.register_view_api()
