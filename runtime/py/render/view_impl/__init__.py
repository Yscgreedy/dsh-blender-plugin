# -*- coding: utf-8 -*-
"""Implementation package for view.py; public facade keeps the original module path."""
from . import api, capture, common, diag, gui, host, isolation, matrices, readback

__all__ = []
for _module in (common, readback, matrices, diag, capture, gui, host, isolation, api):
    for _name, _value in vars(_module).items():
        if _name.startswith("__"):
            continue
        globals()[_name] = _value
        if _name not in __all__:
            __all__.append(_name)
del _module, _name, _value
