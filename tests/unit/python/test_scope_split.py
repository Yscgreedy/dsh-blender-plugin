# -*- coding: utf-8 -*-
"""scope_split：blender_py 写后“我在作用域内 / 越界”的对象判定（issue #34）。

这是 Python 守卫在 aspect 分支上的行为面：不碰 bpy、不跑 Blender，纯数据可复现。

边界：aspect:lights 拥有 LIGHT 对象（新建与修改），MESH 永远不属于任何面；
prefix/collection/object 的语义不变；exclusive（或未声明）全算 mine。
"""
from __future__ import annotations

from runtime.py.core import kit

TABLE = {
    "lights": {"datablocks": ["lights"], "objects": ["LIGHT"]},
    "camera": {"datablocks": ["cameras", "scene.camera"], "objects": ["CAMERA"]},
}


def split(before, after, types=None, scope=None, collections=None, table=TABLE):
    return kit.scope_split(before, after, collections or {}, types or {}, scope or [], table)


def test_new_light_object_is_inside_aspect_lights():
    out = split({}, {"LGT-Key": "sig1"}, {"LGT-Key": "LIGHT"}, [{"kind": "aspect", "value": "lights"}])
    assert out == {"mine": ["LGT-Key"], "outside": []}


def test_modified_mesh_object_is_outside_and_named():
    out = split(
        {"Chair": "a"}, {"Chair": "b"}, {"Chair": "MESH"}, [{"kind": "aspect", "value": "lights"}]
    )
    assert out["outside"] == ["Chair"]
    assert out["mine"] == []


def test_camera_object_belongs_to_camera_not_lights():
    out = split({}, {"Cam": "x"}, {"Cam": "CAMERA"}, [{"kind": "aspect", "value": "lights"}])
    assert out["outside"] == ["Cam"]
    ok = split({}, {"Cam": "x"}, {"Cam": "CAMERA"}, [{"kind": "aspect", "value": "camera"}])
    assert ok["outside"] == []


def test_prefix_collection_object_keep_their_semantics():
    scope = [{"kind": "prefix", "value": "CHAIR_"}]
    out = split({}, {"CHAIR_A": "x", "Other": "y"}, {"CHAIR_A": "MESH", "Other": "MESH"}, scope)
    assert out["mine"] == ["CHAIR_A"]
    assert out["outside"] == ["Other"]
    cols = split({}, {"Cube": "x"}, {"Cube": "MESH"}, [{"kind": "collection", "value": "COL_A"}],
                 collections={"Cube": ["COL_A"]})
    assert cols["outside"] == []
    named = split({}, {"Cube": "x"}, {"Cube": "MESH"}, [{"kind": "object", "value": "Cube"}])
    assert named["outside"] == []


def test_exclusive_or_undeclared_marks_every_object_mine():
    before = {"Cube": "a"}
    after = {"Cube": "b"}
    assert split(before, after, {"Cube": "MESH"}, None) == {"mine": ["Cube"], "outside": []}
    assert split(before, after, {"Cube": "MESH"}, [{"kind": "exclusive"}]) == {
        "mine": ["Cube"],
        "outside": [],
    }


def test_unknown_aspect_value_grants_no_object_type():
    out = split({}, {"LGT-Key": "x"}, {"LGT-Key": "LIGHT"}, [{"kind": "aspect", "value": "light"}])
    assert out["outside"] == ["LGT-Key"]
