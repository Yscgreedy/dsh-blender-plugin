# -*- coding: utf-8 -*-
"""montage 的实现细节包：只放**纯算术**（不 import bpy/numpy），由 montage.py 按文件路径加载。

与 qc_impl / imgtools_impl 同一套约定：子包不进 modules.json（那是公开模块清单），
单测可以直接 import 这里的 budget 模块（无 bpy 依赖）。
"""
