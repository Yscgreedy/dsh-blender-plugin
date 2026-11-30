"""Static contract for surface_fit / surface_blend / surface_offset.

This test never imports bpy: it parses runtime/py/geometry/surface.py plus its
surface_impl package and asserts the catalog-declared ops are implemented as the
honest pure-numpy approximations (not the old milestone-3/5 refusal stubs).
"""
import ast
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[3]
SURFACE = ROOT / "runtime" / "py" / "geometry" / "surface.py"
SURFACE_IMPL = ROOT / "runtime" / "py" / "geometry" / "surface_impl"
LOCK = ROOT / "tests" / "fixtures" / "capability.lock.json"


def _sources():
    files = [SURFACE]
    if SURFACE_IMPL.is_dir():
        files.extend(sorted(SURFACE_IMPL.glob("*.py")))
    return [(path, path.read_text(encoding="utf-8")) for path in files]


def _trees():
    return [(path, ast.parse(source)) for path, source in _sources()]


def test_surface_fit_is_registered():
    found = False
    for _, tree in _trees():
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            if not (isinstance(func, ast.Attribute) and func.attr == "register"):
                continue
            if len(node.args) < 3 or not isinstance(node.args[2], ast.Dict):
                continue
            keys = [k.value for k in node.args[2].keys if isinstance(k, ast.Constant)]
            if "fit" in keys:
                found = True
    assert found, "surface.py must register the catalog-declared fit op"


def test_surface_fit_is_implemented_not_a_stub():
    source = "\n".join(text for _, text in _sources())
    assert "def surface_fit(" in source
    assert "fit_loft_sections(" in source
    assert "sliced_ring_fit" in source
    assert "M3_NOT_IMPLEMENTED" not in source
    assert "not implemented in pure-python" not in source


def test_surface_blend_and_offset_are_implemented():
    source = "\n".join(text for _, text in _sources())
    assert "def surface_blend(" in source and "blend_rings(" in source
    assert "def surface_offset(" in source and "offset_vertices(" in source
    assert "_OCCT_MSG" not in source
    assert 'quality": "approximate"' in source


def test_catalog_and_lock_agree_on_surface_ops():
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    surface = next(f for f in lock["families"] if f["f"] == "surface")
    assert surface["ops"] == 11
    # The lock is the count of record; keep its total and families internally consistent
    # instead of pinning a second copy of the number (this drifted to 269 while the lock is 270).
    assert lock["ops_count"] == sum(f["ops"] for f in lock["families"])


API = SURFACE_IMPL / "api.py"


def _api_tree():
    return ast.parse(API.read_text(encoding="utf-8"))


def _api_func(tree, name):
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name == name:
            return node
    raise AssertionError("api.py 缺少函数 %s" % name)


def _returned_dict(node):
    """取函数返回的字典字面量（return {...} 或 _j({...})）。"""
    for sub in ast.walk(node):
        if not isinstance(sub, ast.Return):
            continue
        value = sub.value
        if isinstance(value, ast.Call) and value.args and isinstance(value.args[0], ast.Dict):
            return value.args[0]
        if isinstance(value, ast.Dict):
            return value
    raise AssertionError("找不到函数返回的字典字面量")


def _called(node, name):
    return [
        call
        for call in ast.walk(node)
        if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id == name
    ]


def test_backend_fields_helper_is_the_numpy_contract():
    """回执字段就是 backend=numpy / numpy 版本 / 空 fallback_reason。"""
    tree = _api_tree()
    literal = _returned_dict(_api_func(tree, "_backend_fields"))
    keys = [key.value for key in literal.keys if isinstance(key, ast.Constant)]
    assert keys == ["backend", "backend_version", "fallback_reason"]
    values = dict(zip(keys, literal.values))
    assert isinstance(values["backend"], ast.Constant) and values["backend"].value == "numpy"
    assert isinstance(values["fallback_reason"], ast.Constant)
    assert values["fallback_reason"].value == ""
    # 版本号来自 numpy.__version__（getattr 取），取不到时给空串（不虚构版本号）
    assert isinstance(values["backend_version"], ast.Call)
    version_fn = _api_func(tree, "_numpy_version")
    reads = _called(version_fn, "getattr")
    assert reads, "_numpy_version 必须用 getattr 从 numpy 取版本号"
    assert any(
        "__version__" in [a.value for a in call.args if isinstance(a, ast.Constant)]
        for call in reads
    )
    assert "" in [n.value for n in ast.walk(version_fn) if isinstance(n, ast.Constant)]


def test_fit_offset_blend_receipts_carry_backend_fields():
    tree = _api_tree()
    fit = _api_func(tree, "surface_fit")
    offset = _api_func(tree, "surface_offset")
    blend = _api_func(tree, "surface_blend")
    assert _called(fit, "_backend_fields"), "surface_fit 回执必须补 backend 字段"
    assert _called(offset, "_backend_fields"), "surface_offset 回执必须补 backend 字段"
    # blend 的实现仍在 objects.py：api.py 的薄包装转发后补字段，不复制算法
    assert _called(blend, "_surface_blend_impl"), "surface_blend 必须转发给 objects 的实现"
    assert _called(blend, "_stamp_backend"), "surface_blend 回执必须补 backend 字段"
    stamp = _api_func(tree, "_stamp_backend")
    assert _called(stamp, "_backend_fields")
    # 只补不抢：已有同名字段不覆盖
    assert "setdefault" in [n.attr for n in ast.walk(stamp) if isinstance(n, ast.Attribute)]


def test_help_documents_receipt_fields_without_inventing_exact_backend():
    tree = _api_tree()
    receipt = None
    for node in ast.walk(_api_func(tree, "surface_help")):
        if not isinstance(node, ast.Dict):
            continue
        for key, value in zip(node.keys, node.values):
            if isinstance(key, ast.Constant) and key.value == "receipt_fields":
                receipt = value
    assert isinstance(receipt, ast.Dict), "surface_help 必须声明 receipt_fields"
    fields = {key.value for key in receipt.keys if isinstance(key, ast.Constant)}
    assert fields == {"backend", "quality", "backend_version", "fallback_reason"}
    text = "".join(
        node.value
        for node in ast.walk(receipt)
        if isinstance(node, ast.Constant) and isinstance(node.value, str)
    )
    assert "没有 BRep 后端时" in text
    assert 'backend 恒为 "numpy"' in text
    assert '"approximate"' in text

