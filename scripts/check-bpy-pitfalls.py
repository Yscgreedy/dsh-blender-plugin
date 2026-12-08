#!/usr/bin/env python3
"""Static AST gate for mechanically enforceable Blender Python pitfalls.

Replaces prose warnings from skills/blender-modeling/references/踩坑对照表.md
and skills/blender-mesh-craft/SKILL.md with deterministic AST checks.
"""
from __future__ import annotations

import ast
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCAN_DIRS = ["runtime/py", "extension/dsh_blender_bridge"]
FACTORY_RESET_ALLOWLIST = {"runtime/py/core/worker.py"}
RNA_BASES = {"Operator", "PropertyGroup", "AddonPreferences", "Panel"}


def attr_chain(node: ast.AST) -> str:
    parts: list[str] = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
    return ".".join(reversed(parts))


def check_source(rel: str, src: str) -> list[str]:
    errors: list[str] = []
    try:
        tree = ast.parse(src, filename=rel)
    except SyntaxError as exc:
        return [f"{rel}:{exc.lineno}: SyntaxError: {exc.msg}"]

    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            chain = attr_chain(node.func)
            if chain.endswith("orphans_purge"):
                errors.append(
                    f"{rel}:{node.lineno}: [BPY001] global orphans_purge() forbidden -> remove only owned datablocks via bpy.data.<coll>.remove(obj)"
                )
            if chain.startswith("bpy.ops.") and node.args and isinstance(node.args[0], ast.Dict):
                errors.append(
                    f"{rel}:{node.lineno}: [BPY002] legacy dict context override '{chain}({{...}})' removed in Blender 4.x -> use 'with bpy.context.temp_override(...):'"
                )
            if chain in {"bpy.ops.wm.read_factory_settings", "bpy.ops.wm.read_homefile"} and rel not in FACTORY_RESET_ALLOWLIST:
                errors.append(
                    f"{rel}:{node.lineno}: [BPY003] '{chain}' unloads the addon -> delete objects individually or reset in worker/headless"
                )
            for kw in node.keywords:
                if kw.arg == "solver" and isinstance(kw.value, ast.Constant) and kw.value.value == "FAST":
                    errors.append(
                        f"{rel}:{node.lineno}: [BPY004] boolean solver='FAST' removed in Blender 5.x -> use 'EXACT' or 'MANIFOLD'"
                    )

        if isinstance(node, ast.Assign):
            for tgt in node.targets:
                if isinstance(tgt, ast.Attribute) and tgt.attr == "solver":
                    if isinstance(node.value, ast.Constant) and node.value.value == "FAST":
                        errors.append(
                            f"{rel}:{node.lineno}: [BPY004] boolean solver='FAST' removed in Blender 5.x -> use 'EXACT' or 'MANIFOLD'"
                        )

        if isinstance(node, ast.ClassDef):
            base_names = {attr_chain(b).split(".")[-1] for b in node.bases}
            if base_names & RNA_BASES:
                for item in node.body:
                    if isinstance(item, ast.Assign) and isinstance(item.value, ast.Call):
                        call_chain = attr_chain(item.value.func)
                        if "props." in call_chain and call_chain.endswith("Property"):
                            errors.append(
                                f"{rel}:{item.lineno}: [BPY006] RNA property uses '=' assignment instead of ':' annotation -> use 'name: {call_chain}(...)'"
                            )
                    if "Operator" in base_names and isinstance(item, ast.FunctionDef) and item.name == "execute":
                        for sub in ast.walk(item):
                            if isinstance(sub, ast.Return) and isinstance(sub.value, ast.Constant) and isinstance(sub.value.value, bool):
                                errors.append(
                                    f"{rel}:{sub.lineno}: [BPY005] Operator.execute() returns bool ({sub.value.value}) -> return {{'FINISHED'}} or {{'CANCELLED'}}"
                                )
    return errors


def main(argv: list[str]) -> int:
    targets = [Path(a) for a in argv] if argv else []
    files: list[Path] = []
    if targets:
        for t in targets:
            files.extend([t] if t.is_file() else sorted(t.rglob("*.py")))
    else:
        for d in SCAN_DIRS:
            p = ROOT / d
            if p.exists():
                files.extend(sorted(p.rglob("*.py")))

    all_errors: list[str] = []
    for f in files:
        try:
            rel = f.resolve().relative_to(ROOT.resolve()).as_posix()
        except ValueError:
            rel = f.as_posix()
        all_errors.extend(check_source(rel, f.read_text(encoding="utf-8", errors="replace")))

    if all_errors:
        print(f"check-bpy-pitfalls: FAIL ({len(all_errors)} violations)", file=sys.stderr)
        for e in all_errors:
            print("  - " + e, file=sys.stderr)
        return 1
    print(f"check-bpy-pitfalls: PASS ({len(files)} Python files checked, 0 BPY001-BPY006 violations)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
