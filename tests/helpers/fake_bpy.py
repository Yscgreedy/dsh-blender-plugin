# -*- coding: utf-8 -*-
"""最小 bpy 替身：记录 render 设置，供伪 bpy 单测与前导行为对拍使用。

只在测试里使用：不 import bpy、不依赖 Blender。`build_bpy` 返回一个可以塞进
`sys.modules["bpy"]` 的 module 对象；`snapshot` 把"落到 bpy 的设置集合"收成 dict。
"""
import re
import types

# Blender 的图片格式 → 文件扩展名（frame_path 需要它拼出实际落盘文件名）。
_FORMAT_EXTENSIONS = {
    "PNG": "png",
    "JPEG": "jpg",
    "BMP": "bmp",
    "TARGA": "tga",
    "TARGA_RAW": "tga",
    "TIFF": "tif",
    "OPEN_EXR": "exr",
    "OPEN_EXR_MULTILAYER": "exr",
    "HDR": "hdr",
    "WEBP": "webp",
    "FFMPEG": "mp4",
    "CINEON": "cin",
    "DPX": "dpx",
    "JPEG2000": "jp2",
}


class FakeImageSettings(object):
    def __init__(self):
        self.file_format = "PNG"


class FakeRender(object):
    """引擎枚举按 Blender 的行为建模：赋值不认识的标识抛 TypeError。"""

    def __init__(self, accepted_engines=("CYCLES",), fail_resolution=False):
        self.accepted_engines = tuple(accepted_engines)
        self._engine = self.accepted_engines[0] if self.accepted_engines else "CYCLES"
        self.engine_sets = []
        self._resolution = [1920, 1080]
        self.resolution_percentage = 100
        self.image_settings = FakeImageSettings()
        self.filepath = "/tmp/blender-default/"
        self.fail_resolution = fail_resolution

    def frame_path(self, frame=0, preview=False, view=""):
        """Blender 的动画命名规则：帧号插在扩展名前；`#` 就地替换（宽度 = # 个数）。

        真实 Blender 的 RenderSettings.frame_path 由 BKE_image_path_from_imformat 实现：
        没有 `#` 时把帧号补在扩展名前（final_cycles.png → final_cycles0003.png），
        有 `#` 时原位替换。这里只复刻回执断言需要的那两种形态。
        """
        number = int(frame) if frame else 1
        path = self.filepath
        if "#" in path:
            return re.sub(r"#+", lambda match: ("%0*d" % (len(match.group(0)), number)), path)
        ext = _FORMAT_EXTENSIONS.get(str(self.image_settings.file_format), "png")
        if path.endswith(("/", "\\")):
            return path + ("%04d.%s" % (number, ext))
        stem, dot, suffix = path.rpartition(".")
        if dot and stem and suffix.isalnum() and len(suffix) <= 5:
            return stem + ("%04d" % number) + dot + suffix
        return path + ("%04d.%s" % (number, ext))

    @property
    def engine(self):
        return self._engine

    @engine.setter
    def engine(self, value):
        self.engine_sets.append(value)
        if value not in self.accepted_engines:
            raise TypeError("enum \"%s\" not found in ('%s')" % (value, "', '".join(self.accepted_engines)))
        self._engine = value

    @property
    def resolution_x(self):
        return self._resolution[0]

    @resolution_x.setter
    def resolution_x(self, value):
        if self.fail_resolution:
            raise TypeError("resolution_x: readonly")
        self._resolution[0] = value

    @property
    def resolution_y(self):
        return self._resolution[1]

    @resolution_y.setter
    def resolution_y(self, value):
        if self.fail_resolution:
            raise TypeError("resolution_y: readonly")
        self._resolution[1] = value


class FakeCycles(object):
    def __init__(self):
        self.samples = 4096
        self.device = "CPU"


class FakeEevee(object):
    def __init__(self):
        self.taa_render_samples = 64


class FakeCamera(object):
    def __init__(self, name):
        self.name = name


class FakeObjects(object):
    def __init__(self, names=()):
        self._by_name = {name: FakeCamera(name) for name in names}

    def get(self, name):
        return self._by_name.get(name)


class FakeData(object):
    def __init__(self, names=()):
        self.objects = FakeObjects(names)


class FakeDevice(object):
    def __init__(self, name, type_, use=False):
        self.name = name
        self.type = type_
        self.use = use


class FakePrefs(object):
    """只认识 accepted 里的后端；未安装的后端赋值抛 TypeError（与 bpy 一致）。"""

    def __init__(self, devices, accepted=("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL")):
        self.devices = list(devices)
        self.accepted = tuple(accepted)
        self._compute_device_type = "NONE"
        self.get_devices_calls = 0

    @property
    def compute_device_type(self):
        return self._compute_device_type

    @compute_device_type.setter
    def compute_device_type(self, value):
        if value != "NONE" and value not in self.accepted:
            raise TypeError("enum \"%s\" not found" % value)
        self._compute_device_type = value

    def get_devices(self):
        self.get_devices_calls += 1


class FakeScene(object):
    def __init__(self, render=None, camera=None):
        self.render = render or FakeRender()
        self.cycles = FakeCycles()
        self.eevee = FakeEevee()
        self.camera = camera


def prefs_for(gpu):
    if gpu:
        return FakePrefs(
            [FakeDevice("CPU", "CPU", use=False), FakeDevice("RTX 4060", "OPTIX", use=False)],
            accepted=("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"),
        )
    return FakePrefs([FakeDevice("CPU", "CPU", use=True)], accepted=())


def build_bpy(accepted_engines=("CYCLES",), gpu=False, cameras=(), scene=None, prefs=None):
    """构造一个可以放进 sys.modules['bpy'] 的假模块。"""
    scene = scene or FakeScene(render=FakeRender(accepted_engines=accepted_engines))
    prefs = prefs if prefs is not None else prefs_for(gpu)
    bpy = types.ModuleType("bpy")
    bpy.context = types.SimpleNamespace(
        scene=scene,
        preferences=types.SimpleNamespace(addons={"cycles": types.SimpleNamespace(preferences=prefs)}),
    )
    bpy.data = FakeData(cameras)
    bpy.app = types.SimpleNamespace(version_string="4.2.0 LTS", version=(4, 2, 0))
    bpy._fake_scene = scene
    bpy._fake_prefs = prefs
    return bpy


def snapshot(scene, prefs):
    """落到 bpy 的设置集合（对拍用；不包含任何断言）。"""
    render = scene.render
    return {
        "engine": render.engine,
        "resolution_x": render.resolution_x,
        "resolution_y": render.resolution_y,
        "resolution_percentage": render.resolution_percentage,
        "file_format": render.image_settings.file_format,
        "filepath": render.filepath,
        "camera": None if scene.camera is None else scene.camera.name,
        "cycles_device": str(getattr(scene.cycles, "device", "") or ""),
        "cycles_samples": int(getattr(scene.cycles, "samples", 0) or 0),
        "eevee_samples": int(getattr(scene.eevee, "taa_render_samples", 0) or 0),
        "compute_device_type": str(prefs.compute_device_type),
        "devices": {str(d.name): bool(d.use) for d in prefs.devices},
    }
