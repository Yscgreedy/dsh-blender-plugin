# -*- coding: utf-8 -*-
"""执行一段渲染前导（真 Python、假 bpy），输出结构化探针结果。

用法：python prelude_probe.py <prelude.py> <spec.json>
spec: {"accepted_engines": [...], "gpu": bool, "cameras": [...], "prefs": "gpu"|"none"?}

stdout 只有一行 JSON：
  {"ok": true, "state": {...}, "receipt": {...}, "exit": 0}
  {"ok": false, "error": "...", "exit": 1}
"""
import io
import json
import os
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fake_bpy  # noqa: E402


def main(argv):
    # 管道里的 stdout 在 Windows 上默认走 ANSI 代码页，会把 → 之类的字符写成非 UTF-8；
    # 统一成 UTF-8，保证同一份 fixture 在 Linux/Windows 上字节一致。
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
    except Exception:
        pass
    prelude_path, spec_path = argv[1], argv[2]
    with open(spec_path, encoding="utf-8") as fh:
        spec = json.load(fh)
    accepted = tuple(spec.get("accepted_engines") or ("CYCLES",))
    bpy = fake_bpy.build_bpy(
        accepted_engines=accepted,
        gpu=bool(spec.get("gpu")),
        cameras=tuple(spec.get("cameras") or ()),
    )
    sys.modules["bpy"] = bpy
    source = open(prelude_path, encoding="utf-8").read()
    captured = io.StringIO()
    real_stdout = sys.stdout
    sys.stdout = captured
    result = {"ok": True, "exit": 0}
    try:
        exec(compile(source, prelude_path, "exec"), {"__name__": "__main__"})
    except BaseException as error:  # noqa: BLE001 - 探针要如实报告前导抛了什么
        result = {
            "ok": False,
            "error": "%s: %s" % (type(error).__name__, error),
            "traceback": traceback.format_exc()[-2000:],
            "exit": 1,
        }
    finally:
        sys.stdout = real_stdout
    result["stdout"] = captured.getvalue()
    result["state"] = fake_bpy.snapshot(bpy._fake_scene, bpy._fake_prefs)
    receipt = None
    for line in reversed(captured.getvalue().splitlines()):
        if line.startswith("DSH_RENDER "):
            receipt = json.loads(line[len("DSH_RENDER "):])
            break
    result["receipt"] = receipt
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))