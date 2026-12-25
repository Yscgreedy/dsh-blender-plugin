"""Finite linear-array specification: no Blender needed to validate parameters."""
import importlib.util
from pathlib import Path

import pytest

PATH = Path(__file__).resolve().parents[3] / "runtime/py/geometry/gn_impl/linear_array.py"
SPEC = importlib.util.spec_from_file_location("test_gn_linear_array", PATH)
assert SPEC is not None and SPEC.loader is not None
ARRAY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ARRAY)


@pytest.mark.parametrize("count,offset", [
    (True, [1, 0, 0]), (0, [1, 0, 0]), (129, [1, 0, 0]), (1.0, [1, 0, 0]),
    (2, [0, 0, 0]), (2, [1e-100, 0, 0]), (2, [1, 2]), (2, [1, 2, 3, 4]),
    (2, [True, 0, 0]), (2, [float("nan"), 0, 0]), (2, [float("inf"), 0, 0]),
    (2, ["1", 0, 0]), (2, [2e6, 0, 0]), (2, "xyz"), (2, [10**400, 0, 0]),
])
def test_invalid_parameters_reject_before_bpy(count, offset):
    with pytest.raises(ValueError):
        ARRAY.linear_array_spec(count, offset)
    with pytest.raises(ValueError):
        ARRAY.build_linear_array(count, offset)


def test_fixed_template_and_independent_parameter_values():
    a = ARRAY.linear_array_spec(3, [-2, 1.5, 0])
    b = ARRAY.linear_array_spec(1, [0, 0, 0])
    assert a["parameters"] == {"count": 3, "offset": [-2.0, 1.5, 0.0]}
    assert b["parameters"] == {"count": 1, "offset": [0.0, 0.0, 0.0]}
    assert len(a["nodes"]) == 5 and len(a["links"]) == 6
    a["nodes"].clear()
    assert len(ARRAY.linear_array_spec(1, [0, 0, 0])["nodes"]) == 5
