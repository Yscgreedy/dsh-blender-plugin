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

def _fake_scene(camera=None):
    """最小 Scene 替身：_see_saved/_see_restore 碰到的渲染与 display 字段都在。"""
    shading = types.SimpleNamespace(
        light="FLAT",
        color_type="MATERIAL",
        single_color=(0.1, 0.2, 0.3),
        show_cavity=False,
        show_shadows=False,
    )
    display = types.SimpleNamespace(shading=shading, render_aa="8")
    render = types.SimpleNamespace(
        engine="CYCLES",
        resolution_x=1920,
        resolution_y=1080,
        resolution_percentage=100,
        filepath="",
        image_settings=types.SimpleNamespace(file_format="PNG", color_mode="RGBA"),
        film_transparent=False,
    )
    return types.SimpleNamespace(
        render=render, display=display, camera=camera, collection=None, frame_current=1
    )


def _fake_bpy(scene, render_writer=None, objects_new=None):
    def _no_new(name, *args, **kwargs):
        raise AssertionError("camera 视角不该创建临时相机：%r" % name)

    data_objects = types.SimpleNamespace(
        new=objects_new or _no_new,
        get=lambda name: None,
        remove=lambda *a, **k: None,
    )
    ops = types.SimpleNamespace(render=types.SimpleNamespace(render=render_writer or (lambda **k: None)))
    return types.SimpleNamespace(
        context=types.SimpleNamespace(
            scene=scene, view_layer=types.SimpleNamespace(update=lambda: None)
        ),
        data=types.SimpleNamespace(objects=data_objects, cameras=types.SimpleNamespace(remove=lambda c: None)),
        ops=ops,
    )


def test_shading_color_type_is_case_insensitive():
    """worker 侧第二道防线：小写 material 不能退化成 Workbench SINGLE 灰模。"""
    w = _load_worker()
    assert w._shading_color_type({"shading": "material"}) == "MATERIAL"
    assert w._shading_color_type({"shading": "MATERIAL"}) == "MATERIAL"
    assert w._shading_color_type({"shading": " Material "}) == "MATERIAL"
    assert w._shading_color_type({"shading": "solid"}) == "SINGLE"
    assert w._shading_color_type({"shading": "wireframe"}) == "SINGLE"
    assert w._shading_color_type({}) == "SINGLE"
    assert w._shading_color_type({"shading": None}) == "SINGLE"


def test_scene_camera_lookup_prefers_the_named_camera_and_fails_loudly():
    w = _load_worker()
    scene_cam = types.SimpleNamespace(name="SceneCam", type="CAMERA")
    named_cam = types.SimpleNamespace(name="Cam_hero", type="CAMERA")
    mesh = types.SimpleNamespace(name="Cube", type="MESH")
    sc = types.SimpleNamespace(camera=scene_cam)
    fake_bpy = types.SimpleNamespace(
        data=types.SimpleNamespace(objects={"Cam_hero": named_cam, "Cube": mesh})
    )

    assert w._see_scene_camera(fake_bpy, sc, {}) is scene_cam
    assert w._see_scene_camera(fake_bpy, sc, {"camera": "Cam_hero"}) is named_cam
    with pytest.raises(LookupError):
        w._see_scene_camera(fake_bpy, sc, {"camera": "Nope"})
    with pytest.raises(LookupError):
        w._see_scene_camera(fake_bpy, sc, {"camera": "Cube"})
    with pytest.raises(LookupError):
        w._see_scene_camera(fake_bpy, types.SimpleNamespace(camera=None), {})


def test_see_camera_viewpoint_without_a_scene_camera_is_a_structured_error(monkeypatch):
    """禁止静默退回广角：缺相机必须是 code=see_camera_missing，且不出图。"""
    w = _load_worker()
    sc = _fake_scene(camera=None)
    fake_bpy = _fake_bpy(sc)
    monkeypatch.setitem(sys.modules, "bpy", fake_bpy)

    out = w._see({"viewpoint": "camera", "width": 640})

    assert out["ok"] is False
    assert out["code"] == "see_camera_missing"
    assert out["viewpoint"] == "camera"
    assert "png_b64" not in out
    assert "相机" in out["error"]
    # 渲染设置与相机都没被改坏（worker 是常驻进程）
    assert sc.render.engine == "CYCLES"
    assert sc.camera is None


def test_see_camera_viewpoint_renders_the_scene_camera_and_restores_state(monkeypatch, tmp_path):
    w = _load_worker()
    scene_cam = types.SimpleNamespace(name="SceneCam", type="CAMERA", data=types.SimpleNamespace(users=1))
    sc = _fake_scene(camera=scene_cam)

    def render_writer(**kwargs):
        with open(sc.render.filepath, "wb") as f:
            f.write(b"PNGDATA")

    fake_bpy = _fake_bpy(sc, render_writer=render_writer)
    monkeypatch.setitem(sys.modules, "bpy", fake_bpy)
    monkeypatch.setattr(w, "_frame_dir", lambda: str(tmp_path))
    monkeypatch.setattr(w, "_see_coverage", lambda *a, **k: None)

    out = w._see({"viewpoint": "camera", "width": 640})

    assert out["ok"] is True
    assert out["viewpoint"] == "camera"
    assert out["camera"] == "SceneCam"
    assert out["width"] == 640
    assert out["height"] == 360
    assert out["png_b64"]
    # 完整还原：engine/resolution/camera/display shading 都不能留在 Workbench 状态
    assert sc.render.engine == "CYCLES"
    assert sc.render.resolution_x == 1920
    assert sc.camera is scene_cam
    assert sc.display.shading.color_type == "MATERIAL"
    assert sc.display.shading.light == "FLAT"


def test_see_restore_puts_display_shading_back():
    """_see_render_setup 改的是 display.shading/render_aa —— 也属于渲染设置，必须还原。"""
    w = _load_worker()
    sc = _fake_scene()
    fake_bpy = types.SimpleNamespace(
        data=types.SimpleNamespace(
            objects=types.SimpleNamespace(remove=lambda *a, **k: None),
            cameras=types.SimpleNamespace(remove=lambda c: None),
        ),
        context=types.SimpleNamespace(view_layer=types.SimpleNamespace(update=lambda: None)),
    )
    saved = w._see_saved(sc)
    sc.render.engine = "BLENDER_WORKBENCH"
    sc.render.resolution_x = 560
    sc.display.shading.light = "STUDIO"
    sc.display.shading.color_type = "SINGLE"
    sc.display.shading.single_color = (0.78, 0.78, 0.78)
    sc.display.shading.show_cavity = True
    sc.display.shading.show_shadows = True
    sc.display.render_aa = "16"

    w._see_restore(fake_bpy, sc, saved, None)

    assert sc.render.engine == "CYCLES"
    assert sc.render.resolution_x == 1920
    assert sc.display.shading.light == "FLAT"
    assert sc.display.shading.color_type == "MATERIAL"
    assert tuple(sc.display.shading.single_color) == (0.1, 0.2, 0.3)
    assert sc.display.shading.show_cavity is False
    assert sc.display.shading.show_shadows is False
    assert sc.display.render_aa == "8"
