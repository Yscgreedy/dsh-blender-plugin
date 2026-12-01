/**
 * 声明式 render 的唯一参数配置对象（issue #19，抽取阶段）。
 *
 * 旧契约：engine / resolution / samples / device / format / output / camera 各自拼一段
 * Python 字面量，经「参数 → 字符串片段 → Python 源码 → bpy 赋值」四跳才落地。
 * 现在只做一次序列化：一个 JSON payload，落地在
 * `runtime/py/render/config_impl/apply.py` 的 `apply_render_config`。
 *
 * 本阶段只搬不改行为：字段归一化逐条对齐旧 `renderPrelude`（含 output 的尾分隔符规则、
 * camera 的 undefined/true/字符串三态、samples 的 min 1 截断），不新增失败路径。
 * 失败显性化（DSH_RENDER_ERROR / 非零退出 / 入参 fail-closed）在后续切片。
 */
import path from 'node:path'
import { PY_ROOT } from '../paths.js'
import { normalizeComputeDeviceType, normalizeRenderDevice } from './render-device.js'

/** payload 版本：Python 侧只认这一个版本号。 */
export const RENDER_CONFIG_VERSION = 1

export interface RenderConfig {
  version: number
  /** 旧实现：`params.engine ? String(params.engine) : null`（不做 trim）。 */
  engine: string | null
  /** 旧实现用 `String(params.engine ?? '').trim()` 判断回执里的 engine_source。 */
  engine_requested: boolean
  /** `[width, height]`；数组不存在/长度不为 2 时是 null。非有限数用 null 占位（JSON 无 NaN）。 */
  resolution: [number | null, number | null] | null
  samples: number | null
  device: string
  compute_device_type: string
  format: string | null
  output: string | null
  camera: string | true | null
}

function asString(value: unknown): string {
  return value === undefined || value === null ? '' : String(value)
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null
}

/** 旧 `renderPrelude` 的 output 规则：含 # 或已带分隔符就原样，否则补一个 path.sep。 */
export function legacyRenderOutput(value: unknown): string | null {
  if (!value) return null
  const out = asString(value)
  return out.includes('#') || out.endsWith('/') || out.endsWith('\\') ? out : out + path.sep
}

/**
 * 把 render 参数收成唯一配置对象。归一化口径与旧 `renderPrelude` 逐条一致：
 * 不做类型/范围校验（那是后续切片的 fail-closed），只保证落到 bpy 的值相同。
 */
export function buildRenderConfig(params: Record<string, unknown>): RenderConfig {
  const res = params.resolution
  const resolution: [number | null, number | null] | null =
    Array.isArray(res) && res.length === 2
      ? [finiteOrNull(Number(res[0])), finiteOrNull(Number(res[1]))]
      : null
  const samples =
    params.samples === undefined || params.samples === null
      ? null
      : Math.max(1, Math.trunc(Number(params.samples) || 1))
  return {
    version: RENDER_CONFIG_VERSION,
    engine: params.engine ? asString(params.engine) : null,
    engine_requested: String(params.engine ?? '').trim() !== '',
    resolution,
    samples,
    device: normalizeRenderDevice(params.device),
    compute_device_type: normalizeComputeDeviceType(params.compute_device_type),
    format: params.format ? asString(params.format) : null,
    output: legacyRenderOutput(params.output),
    camera:
      params.camera === undefined ? null : params.camera === true ? true : asString(params.camera),
  }
}

/** 注入用的 JSON 文本（Python 侧 json.loads 的唯一输入）。 */
export function renderConfigPayload(config: RenderConfig): string {
  return JSON.stringify(config)
}

/** Python 侧的落地实现（按 __file__ 定位 exec，与 channels_impl/metrics.py 同一套加载方式）。 */
export function renderConfigModulePath(): string {
  return path.join(PY_ROOT, 'py', 'render', 'config_impl', 'apply.py')
}

/** render 的唯一前置脚本：一个 JSON payload + 一次 apply_render_config 调用。 */
export function renderConfigPrelude(config: RenderConfig): string {
  const payloadLiteral = JSON.stringify(renderConfigPayload(config))
  const moduleLiteral = JSON.stringify(renderConfigModulePath())
  return [
    'import bpy, json as _dsh_rcjson',
    '_dsh_render_config = _dsh_rcjson.loads(' + payloadLiteral + ')',
    '_dsh_render_config_py = ' + moduleLiteral,
    '_dsh_render_config_ns = {"__name__": "dsh_render_config", "__file__": _dsh_render_config_py}',
    'with open(_dsh_render_config_py, encoding="utf-8") as _dsh_rcfh:',
    '    exec(compile(_dsh_rcfh.read(), _dsh_render_config_py, "exec"), _dsh_render_config_ns)',
    '_dsh_render_prefs = None',
    '_dsh_render_prefs_error = None',
    'try:',
    '    _dsh_render_prefs = bpy.context.preferences.addons["cycles"].preferences',
    'except Exception as _dsh_rce:',
    '    _dsh_render_prefs_error = _dsh_rce',
    '_dsh_render_config_ns["apply_render_config"](_dsh_render_config, bpy.context.scene, bpy.data, bpy.app.version_string, tuple(bpy.app.version), _dsh_render_prefs, _dsh_render_prefs_error)',
  ].join(String.fromCharCode(10))
}
