"""Image datablock cleanup for the viewport screenshot command (issue #74).

Both capture paths create or load an Image datablock. Before the fix, an
exception in `foreach_set` / `scale` / `save` skipped the matching
`bpy.data.images.remove(...)`, so every failed capture left an image (and, on the
window-grab path, its decoded pixels) in the .blend file.

No Blender here: the GPU offscreen, the screen areas and bpy.data.images are
doubles; only the cleanup contract is under test.
"""

from __future__ import annotations

import importlib
import sys
import types

import bpy_stub

bpy = bpy_stub.install()
screenshot = importlib.import_module("extension.dsh_blender_bridge.commands.core.screenshot")


class _Pixels:
    def __init__(self, store):
        self.store = store

    def foreach_set(self, values):
        if self.store.fail_pixels:
            raise RuntimeError("foreach_set exploded")
        self.store.pixels_set += 1


class _Image:
    def __init__(self, store, name, size):
        self.store = store
        self.name = name
        self.size = size
        self.filepath_raw = ""
        self.file_format = ""
        self.pixels = _Pixels(store)
        self.saves = 0
        self.scales = []

    def save(self):
        if self.store.fail_save:
            raise RuntimeError("save exploded")
        self.saves += 1

    def scale(self, width, height):
        if self.store.fail_scale:
            raise RuntimeError("scale exploded")
        self.scales.append((width, height))
        self.size = (width, height)


class _Images:
    """bpy.data.images double: records every created/loaded and removed image."""

    def __init__(self):
        self.created = []
        self.loaded = []
        self.removed = []
        self.fail_pixels = False
        self.fail_save = False
        self.fail_scale = False
        self.pixels_set = 0

    def new(self, name, width, height, alpha=True):
        image = _Image(self, name, (width, height))
        self.created.append(image)
        return image

    def load(self, filepath):
        image = _Image(self, "loaded", (64, 64))
        self.loaded.append(image)
        return image

    def remove(self, image):
        self.removed.append(image)


class _GPUBuffer:
    """gpu.types.Buffer double: numpy-convertible and carries `dimensions`."""

    def __init__(self, size):
        self.dimensions = 0
        self._data = bytearray(size)

    def __len__(self):
        return len(self._data)

    def __getitem__(self, index):
        return self._data[index]


class _Offscreen:
    def __init__(self, width, height):
        self.texture_color = types.SimpleNamespace(read=lambda: _GPUBuffer(width * height * 4))
        self.freed = False
        self.drawn = 0

    def draw_view3d(self, *args, **kwargs):
        self.drawn += 1

    def free(self):
        self.freed = True


class _Region:
    type = "WINDOW"
    width = 4
    height = 4


def _install_screen(monkeypatch):
    area = types.SimpleNamespace(
        type="VIEW_3D",
        spaces=types.SimpleNamespace(
            active=types.SimpleNamespace(region_3d=types.SimpleNamespace(view_matrix=1, window_matrix=2))
        ),
        regions=[_Region()],
    )
    monkeypatch.setattr(bpy.context, "screen", types.SimpleNamespace(areas=[area]), raising=False)
    return area


def _install_gpu(monkeypatch, offscreen_factory=_Offscreen):
    gpu = types.ModuleType("gpu")
    gpu.types = types.SimpleNamespace(GPUOffScreen=offscreen_factory)
    monkeypatch.setitem(sys.modules, "gpu", gpu)


def _install_window_grab(monkeypatch):
    monkeypatch.setattr(
        bpy.ops.screen, "screenshot_area", lambda filepath=None: None, raising=False
    )


def test_a_successful_offscreen_capture_removes_its_image(monkeypatch):
    images = _Images()
    monkeypatch.setattr(bpy.data, "images", images, raising=False)
    _install_screen(monkeypatch)
    _install_gpu(monkeypatch)
    result = screenshot.ScreenshotCommands().get_viewport_screenshot(
        max_size=8, filepath="C:/tmp/shot.png"
    )
    assert result["method"] == "offscreen"
    assert len(images.created) == 1
    assert images.created[0].saves == 1
    assert images.removed == images.created


def test_the_offscreen_image_is_removed_when_foreach_set_raises(monkeypatch):
    images = _Images()
    images.fail_pixels = True
    monkeypatch.setattr(bpy.data, "images", images, raising=False)
    _install_screen(monkeypatch)
    _install_gpu(monkeypatch)
    _install_window_grab(monkeypatch)

    result = screenshot.ScreenshotCommands().get_viewport_screenshot(
        max_size=8, filepath="C:/tmp/shot.png"
    )
    # foreach_set blew up, so the command fell back to the window grab...
    assert result["method"] == "window_grab"
    assert len(images.created) == 1
    # ...and the fallback's own image is gone too; both datablocks are removed.
    assert images.removed == images.created + images.loaded


def test_the_offscreen_image_is_removed_when_save_raises(monkeypatch):
    images = _Images()
    images.fail_save = True
    monkeypatch.setattr(bpy.data, "images", images, raising=False)
    _install_screen(monkeypatch)
    _install_gpu(monkeypatch)
    _install_window_grab(monkeypatch)

    screenshot.ScreenshotCommands().get_viewport_screenshot(max_size=8, filepath="C:/tmp/shot.png")
    assert len(images.created) == 1
    assert images.removed == images.created + images.loaded


def test_the_window_grab_image_is_removed_when_scale_raises(monkeypatch):
    images = _Images()
    images.fail_scale = True
    monkeypatch.setattr(bpy.data, "images", images, raising=False)
    _install_screen(monkeypatch)

    def no_gpu(width, height):
        raise RuntimeError("no GPU context")

    _install_gpu(monkeypatch, offscreen_factory=no_gpu)
    _install_window_grab(monkeypatch)

    result = screenshot.ScreenshotCommands().get_viewport_screenshot(
        max_size=8, filepath="C:/tmp/shot.png"
    )
    assert result["error"] == "scale exploded"
    assert len(images.loaded) == 1
    assert images.removed == images.loaded
