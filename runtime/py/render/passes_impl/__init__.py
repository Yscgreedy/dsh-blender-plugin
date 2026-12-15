# -*- coding: utf-8 -*-
"""render pass 实现包（depth / normal / object_index 的采集与 manifest）。

不是公开 preload 模块：队列渲染作业按 __file__ 定位 passes_impl/capture.py 并 exec，
capture.py 再按 __file__ 加载同目录 manifest.py。
import 安全：不 eager import 子模块（需要 numpy，只在收尾/单测里加载）。
"""
__all__ = ["capture", "manifest"]
