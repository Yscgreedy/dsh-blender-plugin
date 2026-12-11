"""Unit tests for worker.py blender_see framing/camera helpers."""

import importlib.util
import pathlib
import sys
import types

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[3]
WORKER_FILE = ROOT / "runtime" / "py" / "core" / "worker.py"


def _load_worker():
    spec = importlib.util.spec_from_file_location("test_worker_see_mod", WORKER_FILE)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_parse_vec3_handles_lists_and_strings():
    w = _load_worker()
    assert w._parse_vec3([1, "2.5", -3], "from") == (1.0, 2.5, -3.0)
    assert w._parse_vec3("1.62,-2.55,0.82", "from") == (1.62, -2.55, 0.82)
    assert w._parse_vec3("2 -3 1", "from") == (2.0, -3.0, 1.0)
    with pytest.raises(ValueError):
        w._parse_vec3("1.0, 2.0", "from")
    with pytest.raises(ValueError):
        w._parse_vec3("bad", "from")


def test_see_camera_parses_before_creating_camera_and_accepts_strings():
    w = _load_worker()
    created_cams = []
    created_objs = []

    class FakeCamObj:
        def __init__(self, name, data):
            self.name = name
            self.data = data
            self.location = None
            self.rotation_euler = None

    class FakeCollection:
        def __init__(self):
            self.linked = []

        def link(self, obj):
            self.linked.append(obj)

    sc = types.SimpleNamespace(collection=types.SimpleNamespace(objects=FakeCollection()), camera=None)
    fake_bpy = types.SimpleNamespace(
        data=types.SimpleNamespace(
            cameras=types.SimpleNamespace(
                new=lambda name: created_cams.append(name)
                or types.SimpleNamespace(lens=50.0, type="PERSP", ortho_scale=10.0)
            ),
            objects=types.SimpleNamespace(
                new=lambda name, data: created_objs.append(name) or FakeCamObj(name, data)
            ),
        )
    )

    with pytest.raises(ValueError):
        w._see_camera(fake_bpy, sc, {"from": "invalid", "look_at": [0, 0, 0]}, None)
    assert created_cams == []
    assert created_objs == []

    cam = w._see_camera(fake_bpy, sc, {"from": "1.6,-2.5,0.8", "look_at": "0 0 0.2"}, None)
    assert cam.location == (1.6, -2.5, 0.8)
    assert sc.camera is cam


def test_see_restore_grabs_camera_data_before_removing_object():
    w = _load_worker()
    removed_objs = []
    removed_cams = []

    class FakeCamData:
        def __init__(self):
            self.users = 0

    class FakeCam:
        def __init__(self, data):
            self._data = data
            self._removed = False

        @property
        def data(self):
            if self._removed:
                raise ReferenceError("StructRNA of type Object has been removed")
            return self._data

    cam_data = FakeCamData()
    cam = FakeCam(cam_data)

    def remove_obj(obj, do_unlink=False):
        removed_objs.append((obj, do_unlink))
        obj._removed = True

    def remove_cam(cd):
        removed_cams.append(cd)

    fake_bpy = types.SimpleNamespace(
        data=types.SimpleNamespace(
            objects=types.SimpleNamespace(remove=remove_obj),
            cameras=types.SimpleNamespace(remove=remove_cam),
        ),
        context=types.SimpleNamespace(view_layer=types.SimpleNamespace(update=lambda: None)),
    )
    sc = types.SimpleNamespace(
        render=types.SimpleNamespace(
            engine="CYCLES",
            resolution_x=1920,
            resolution_y=1080,
            resolution_percentage=100,
            filepath="",
            image_settings=types.SimpleNamespace(file_format="PNG", color_mode="RGBA"),
            film_transparent=False,
        ),
        camera=cam,
    )
    saved = {
        "engine": "CYCLES",
        "rx": 1280,
        "ry": 720,
        "pct": 100,
        "fp": "",
        "fmt": "PNG",
        "cm": "RGBA",
        "transparent": False,
        "camera": None,
    }

    w._see_restore(fake_bpy, sc, saved, cam)
    assert removed_objs == [(cam, True)]
    assert removed_cams == [cam_data]


def test_fit_bbox_accepts_list_of_object_names(monkeypatch):
    w = _load_worker()

    class FakeVec(tuple):
        def __new__(cls, coords):
            return super().__new__(cls, coords)

    class FakeMatrix:
        def __matmul__(self, vec):
            return vec

    plinth = types.SimpleNamespace(
        name="Plinth_Main",
        type="MESH",
        hide_render=False,
        hide_viewport=False,
        matrix_world=FakeMatrix(),
        bound_box=[(-0.3, -0.3, 0.0), (0.3, 0.3, 0.55)],
    )
    fake_bpy = types.SimpleNamespace(
        context=types.SimpleNamespace(
            scene=types.SimpleNamespace(objects=[plinth]),
            selected_objects=[],
        ),
        data=types.SimpleNamespace(
            objects={"Plinth_Main": plinth},
        ),
    )
    fake_mathutils = types.SimpleNamespace(Vector=FakeVec)
    monkeypatch.setitem(sys.modules, "bpy", fake_bpy)
    monkeypatch.setitem(sys.modules, "mathutils", fake_mathutils)

    bmin, bmax, names = w._fit_bbox(["Plinth_Main"])
    assert names == ["Plinth_Main"]
    assert tuple(bmin) == (-0.3, -0.3, 0.0)
    assert tuple(bmax) == (0.3, 0.3, 0.55)
