# -*- coding: utf-8 -*-
"""执行渲染前导（真 Python、假 bpy），输出结构化探针结果。

单用例（原入口，保持不变）：
    python prelude_probe.py <prelude.py> <spec.json>
批量（一个解释器跑 N 个用例，省掉 N-1 次进程冷启动）：
    python prelude_probe.py --batch <batch.json> [<partial.json>]

spec: {"accepted_engines": [...], "gpu": bool, "cameras": [...], "prefs": "gpu"|"none"?}
batch: {"cases": [{"name", "mode": "probe"|"exec", "prelude", "spec"}],
        "concurrency": 4, "timeout_sec": 120}
  · probe：同进程 exec，拿 state / receipt / error（正常路径，失败由断言判定）；
  · exec：子进程执行（失败路径会 os._exit(1)，同进程会把探针一起带走），并发跑。

stdout 只有一行 JSON：
  单用例：{"ok": true, "state": {...}, "receipt": {...}, "exit": 0}
          {"ok": false, "error": "...", "exit": 1}
  批量：  {"cases": {"<name>": <单用例结果>}, "failed": [...]}
"""
import concurrent.futures
import io
import json
import os
import subprocess
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import fake_bpy  # noqa: E402
import prelude_exec  # noqa: E402 - 只借它的 --child 入口（失败路径必须子进程隔离）


def _utf8_stdout():
    # 管道里的 stdout 在 Windows 上默认走 ANSI 代码页，会把 → 之类的字符写成非 UTF-8；
    # 统一成 UTF-8，保证同一份 fixture 在 Linux/Windows 上字节一致。
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
    except Exception:
        pass


def _install_bpy(spec):
    """装一份全新的假 bpy 到 sys.modules —— 每个用例独立，互不带状态。"""
    bpy = fake_bpy.build_bpy(
        accepted_engines=tuple(spec.get("accepted_engines") or ("CYCLES",)),
        gpu=bool(spec.get("gpu")),
        cameras=tuple(spec.get("cameras") or ()),
    )
    sys.modules["bpy"] = bpy
    return bpy


def probe_case(prelude_path, spec_path):
    """同进程 exec 一个前导；返回 {"ok", "exit", "state", "receipt", "stdout", ...}。"""
    with open(spec_path, encoding="utf-8") as fh:
        spec = json.load(fh)
    bpy = _install_bpy(spec)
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
    return result


def exec_case(prelude_path, spec_path, timeout_sec):
    """子进程 exec：保留真实退出码与 stdout（失败路径 os._exit(1) 不会带走探针）。"""
    env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUTF8="1")
    proc = subprocess.run(
        [
            sys.executable,
            os.path.abspath(prelude_exec.__file__),
            "--child",
            prelude_path,
            spec_path,
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout_sec,
        env=env,
    )
    return {
        "ok": proc.returncode == 0,
        "exit": proc.returncode,
        "stdout": proc.stdout or "",
        "stderr": proc.stderr or "",
    }


def _flush(path, results):
    """逐案落盘：批量驱动半路挂掉时，调用方还能知道哪些用例跑完了。"""
    if not path:
        return
    try:
        with open(path, "w", encoding="utf-8") as fh:
            json.dump({"cases": results}, fh, ensure_ascii=False, sort_keys=True)
    except OSError:
        pass


def run_batch(batch_path, partial_path=""):
    with open(batch_path, encoding="utf-8") as fh:
        batch = json.load(fh)
    cases = batch.get("cases") or []
    timeout_sec = float(batch.get("timeout_sec") or 120)
    results = {}
    exec_cases = []
    for case in cases:
        if str(case.get("mode") or "probe") == "exec":
            exec_cases.append(case)
            continue
        results[case["name"]] = probe_case(case["prelude"], case["spec"])
        _flush(partial_path, results)
    if exec_cases:
        workers = max(1, min(len(exec_cases), int(batch.get("concurrency") or 4)))
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            pending = {
                pool.submit(exec_case, case["prelude"], case["spec"], timeout_sec): case["name"]
                for case in exec_cases
            }
            for future in concurrent.futures.as_completed(pending):
                results[pending[future]] = future.result()
                _flush(partial_path, results)
    failed = sorted(name for name, value in results.items() if not value.get("ok"))
    print(json.dumps({"cases": results, "failed": failed}, ensure_ascii=False, sort_keys=True))
    return 0


def main(argv):
    _utf8_stdout()
    if len(argv) >= 3 and argv[1] == "--batch":
        return run_batch(argv[2], argv[3] if len(argv) > 3 else "")
    prelude_path, spec_path = argv[1], argv[2]
    result = probe_case(prelude_path, spec_path)
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
