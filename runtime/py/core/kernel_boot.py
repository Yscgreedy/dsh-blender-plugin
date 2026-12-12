# -*- coding: utf-8 -*-
"""共享内核的取用入口 —— require_kit() / kernel_or_none() / DEPS（唯一实现）。

为什么存在：注入内核的取法曾复制 21 份，每份都是"取 K = sys.modules.get(...) → getattr(K, 'dsh_kit', None)"。
复制品之间已经漂移：有的把 None 传下去让调用方 AttributeError，有的自己抛 RuntimeError，个别模块干脆
现场造一个假 kit 顶上。于是"没注入"这种最常见现场故障报出来的错五花八门，而且都不说怎么修。

运行时的事实（决定了这里的形状）：runtime 模块不是按包 import 的 —— preload / worker --boot /
KERNEL_BOOTSTRAP 内联都是把源码 exec 进**独立命名空间**；独立命名空间没有包上下文，跨域 import 又被
布局契约禁止。所以共享只能走 sys.modules：本文件由 kit.py 在注入尾部装载，登记成
sys.modules["dsh_kernel_boot"]，其它模块一律 `from dsh_kernel_boot import require_kit`。

用法：
    from dsh_kernel_boot import require_kit
    _KIT = require_kit("perf")          # 没注入 ⇒ 抛 KernelNotInjected（带可执行 fix），不是 None
    _j = _KIT.j

    from dsh_kernel_boot import kernel_or_none
    K = kernel_or_none()                # worker / 离线引导这类"可能没宿主"的路径：None 是合法结果

保留自己引导的四处（其余模块一律走这里；理由写在各自的 docstring 里）：
    core/kit.py          引导件本身：它把本文件装进 sys.modules，也是唯一允许读内核条目的另一处；
    core/offline_bootstrap.py 逃生口：后端全挂时它就是那个"从零装内核"的人（用 ensure_kernel）；
    core/worker.py       worker 进程自举：--boot 之前没有任何人注入，它只补 bpy/math/mathutils；
    geometry/generator.py + geometry/sculpt.py
                         这两个模块带一个**只含 j() 的最小 kit 兜底**：generator 的产物跑在
                         `blender -b --factory-startup` 的全新进程里（POSTLUDE 是写出去的脚本，
                         不可能 import 本文件），sculpt 与它同款是为了"裸 import 也不炸"。
                         兜底只补 j()，缺真内核时首次真正调用仍然失败 —— 不静默冒充可用。

DEPS 是**声明**不是探测（运行时不读文件、不做 import）：模块 → 它需要的 kit 能力。
它与 runtime/py/modules.json 由 tests/unit/python/test_kernel_boot.py 双向对齐（覆盖 + 无多余项）。
能力词表：kit（K.dsh_kit 本身）/ ports（kit 的跨域端口表）/ kernel（持久内核模块的运行时属性与存储）。
"""
import sys

__all__ = [
    "CAPABILITIES",
    "DEPS",
    "KERNEL_MODULE",
    "KernelNotInjected",
    "ensure_kernel",
    "install",
    "kernel_or_none",
    "require_kit",
]

KERNEL_MODULE = "dsh_rt_kernel"
BOOT_MODULE = "dsh_kernel_boot"
#: DEPS 里允许出现的能力名（词表唯一）
CAPABILITIES = ("kit", "ports", "kernel")

FIX = (
    "先走 boot/install_kernel —— blender_py / blender_run 的 KERNEL_BOOTSTRAP 会自动注入；"
    "裸 python 先 exec runtime/py/core/kit.py（它把 K.dsh_kit 挂上），"
    "或从 runtime/py/core 入口加载（import runtime.py.core.kit）后再取；"
    "离线无宿主路径改用 runtime/py/core/offline_bootstrap.py。"
)


class KernelNotInjected(RuntimeError):
    """结构化错误：内核模块或 K.dsh_kit 不在场。

    code 固定 "kernel_not_injected"；module 是谁在要，need 是要什么，fix 是怎么修。
    str() 里必须带 fix —— 现场最常见的失败是"不知道该往哪儿注入"。
    """

    code = "kernel_not_injected"

    def __init__(self, module=None, need="dsh_kit", fix=None):
        self.module = str(module or "<unknown>")
        self.need = str(need)
        self.fix = str(fix or FIX)
        RuntimeError.__init__(self, self._message())

    def _message(self):
        return ("共享内核没注入：模块 %r 需要 K.%s，但 sys.modules[%r] 里拿不到。fix：%s"
                % (self.module, self.need, KERNEL_MODULE, self.fix))

    def as_dict(self):
        """回执友好的形状（ok:false + code + fix），供 dispatch 边界直接吐给调用方。"""
        return {"ok": False, "code": self.code, "module": self.module, "need": self.need,
                "fix": self.fix, "error": str(self)}


def kernel_or_none():
    """持久内核模块；没注入返回 None（调用方自己决定降级，不要在这里假装无事）。

    全仓读 sys.modules[KERNEL_MODULE] 的地方只剩两处：本函数与 kit.py 的自举。
    """
    return sys.modules.get(KERNEL_MODULE)


def ensure_kernel(create=True):
    """持久内核模块；没有就建一个空模块并登记（离线引导 / worker 自举的显式分支）。"""
    K = kernel_or_none()
    if K is not None or not create:
        return K
    import types

    K = types.ModuleType(KERNEL_MODULE)
    sys.modules[KERNEL_MODULE] = K
    return K


def require_kit(module=None):
    """返回注入的 K.dsh_kit。没注入就抛 KernelNotInjected —— **不返回 None**。

    返回 None 的代价是调用方在几百行之后 AttributeError，报错点离病因很远（本次收敛的直接动因）。
    """
    K = kernel_or_none()
    kit = getattr(K, "dsh_kit", None) if K is not None else None
    if kit is None:
        raise KernelNotInjected(module if module else "<unknown>")
    return kit


def install(K=None):
    """登记 sys.modules[BOOT_MODULE] 并把本模块挂到内核上；返回本模块（幂等）。

    唯一调用点：kit.py 尾部（kit 是"任何注入路径都先执行"的引导件）。重复调用无副作用。
    """
    mod = sys.modules.get(__name__) or sys.modules.get(BOOT_MODULE)
    if mod is None:                     # 被 exec 成匿名字典（不是模块对象）时无处可登记
        return None
    sys.modules[BOOT_MODULE] = mod
    target = K if K is not None else kernel_or_none()
    if target is not None:
        target.kernel_boot = mod
    return mod


#: 模块 → 需要的 kit 能力。键 == runtime/py/modules.json 的模块名（parity 测试双向校验）。
#: 空元组 = 不碰内核（纯函数模块 / 独立脚本），不是"忘了填"。
DEPS = {
    "kit":               ("kit", "ports", "kernel",),
    "contract":          ("kit", "ports", "kernel",),
    "gate":              ("kit", "ports", "kernel",),
    "txn":               ("kit", "kernel",),
    "snapshots":         ("kernel",),
    "raycast_batch":     (),
    "runner":            ("kit", "kernel",),
    "worker":            ("kit", "kernel",),
    "planner":           ("kit", "kernel",),
    "presets":           ("kit", "kernel",),
    "pipeline":          ("kit", "kernel",),
    "perf":              ("kit", "kernel",),
    "evalharness":       ("kit", "kernel",),
    "motion":            ("kit", "kernel",),
    "sweep":             ("kit", "kernel",),
    "audit":             ("kit", "kernel",),
    "asset":             ("kit", "kernel",),
    "anim":              ("kit", "kernel",),
    "offline_bootstrap": ("kit", "kernel",),
    "framing":           (),
    "otsu":              (),
    "geo":               ("kit", "kernel",),
    "mesh_fix":          ("kit", "kernel",),
    "sculpt":            ("kit", "kernel",),
    "shapegen":          ("kit", "ports", "kernel",),
    "shapesolve":        ("kit", "kernel",),
    "faceeval":          ("kit", "kernel",),
    "blockout":          ("kit", "kernel",),
    "surface":           ("kit", "kernel",),
    "assembly":          ("kit", "kernel",),
    "clearance":         ("kit", "kernel",),
    "vehicle":           ("kit", "ports", "kernel",),
    "human":             ("kit", "kernel",),
    "view":              ("kit", "ports", "kernel",),
    "qc":                ("kit", "kernel",),
    "qc_render":         ("kit", "kernel",),
    "render_guard":      ("kit", "kernel",),
    "material":          ("kit", "kernel",),
    "visualreport":      ("kit", "kernel",),
    "imgtools":          ("kit", "kernel",),
    "calib":             ("kit", "kernel",),
    "montage":           ("kit", "kernel",),
    "toon":              ("kit", "kernel",),
    "deliver":           ("kit", "ports", "kernel",),
    "printcheck":        ("kit", "kernel",),
    "open3d_check":      (),
    "generator":         ("kit", "kernel",),
    "uv_tools":          ("kit", "kernel",),
    "kernel_boot":       ("kernel",),
    "selectors":         (),
    "sandbox":           (),
}
