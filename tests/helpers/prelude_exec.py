# -*- coding: utf-8 -*-
"""在**子进程**里执行渲染前导（真 Python、假 bpy），保留真实退出码与 stdout。

为什么需要子进程：失败路径会调 `os._exit(1)` 硬退出，同进程 exec 会把探针一起带走，
拿不到 DSH_RENDER_ERROR。这里父进程只负责收集 returncode/stdout。

用法：python prelude_exec.py <prelude.py> <spec.json>
输出（stdout 最后一行 JSON）：{"exit": 1, "stdout": "...", "stderr": "..."}
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fake_bpy  # noqa: E402


def run_child(prelude_path, spec_path):
    with open(spec_path, encoding="utf-8") as fh:
        spec = json.load(fh)
    bpy = fake_bpy.build_bpy(
        accepted_engines=tuple(spec.get("accepted_engines") or ("CYCLES",)),
        gpu=bool(spec.get("gpu")),
        cameras=tuple(spec.get("cameras") or ()),
    )
    sys.modules["bpy"] = bpy
    with open(prelude_path, encoding="utf-8") as fh:
        source = fh.read()
    exec(compile(source, prelude_path, "exec"), {"__name__": "__main__"})
    return 0


def main(argv):
    if len(argv) >= 4 and argv[1] == "--child":
        return run_child(argv[2], argv[3])
    proc = subprocess.run(
        [sys.executable, os.path.abspath(__file__), "--child", argv[1], argv[2]],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
        env=dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUTF8="1"),
    )
    print(
        json.dumps(
            {"exit": proc.returncode, "stdout": proc.stdout, "stderr": proc.stderr},
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
