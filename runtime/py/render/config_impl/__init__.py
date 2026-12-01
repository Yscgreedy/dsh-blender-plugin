# -*- coding: utf-8 -*-
"""render 前置配置实现包（结构化 payload 的读取与落地）。

不是公开 preload 模块：队列渲染前导按 __file__ 定位 config_impl/apply.py 并 exec。
import 安全：不 import bpy，调用方注入 scene/data/prefs/version。
"""
__all__ = ["apply"]
