/**
 * 声明式 render 的唯一参数配置对象（issue #19，失败显性化阶段）。
 *
 * 抽取阶段（19a）只换传递方式：一个 JSON payload + apply_render_config。
 * 本阶段加三件事：
 *   1. 起进程之前做严格校验：非法参数抛 `RenderConfigError`
 *      （code=render_config_invalid + field），不再悄悄改成默认值；
 *   2. Python 落地失败（DSH_RENDER_ERROR）优先于进程退出码，作业记为 failed；
 *   3. 两个错误码分层：render_config_invalid（入参非法）/
 *      render_config_apply_failed（落地失败，含 Python 模块加载失败）。
 */
import path from 'node:path'
import { isArray, isRecord } from '../foundation/json.js'
import { PY_ROOT } from '../paths.js'
import { COMPUTE_DEVICE_TYPES, normalizeComputeDeviceType } from './render-device.js'

export const RENDER_CONFIG_VERSION = 1

export type RenderConfigField =
  | 'config'
  | 'version'
  | 'engine'
  | 'resolution'
  | 'samples'
  | 'device'
  | 'compute_device_type'
  | 'format'
  | 'output'
  | 'frames'
  | 'camera'

export interface RenderConfig {
  version: number
  engine: string | null
  engine_requested: boolean
  resolution: [number, number] | null
  samples: number | null
  device: string
  compute_device_type: string
  format: string | null
  output: string | null
  /** 本次渲染的帧区间（[start,end]）；Python 侧只用它算实际落盘文件名。 */
  frames: [number, number] | null
  camera: string | true | null
}

/** 入参非法：错误码固定，field 指向第一个失败字段（作业回执的 evidence.field）。 */
export class RenderConfigError extends Error {
  readonly code = 'render_config_invalid'
  readonly field: RenderConfigField
  readonly value: unknown
  readonly evidence: { code: string; field: RenderConfigField; value: unknown }

  constructor(field: RenderConfigField, value: unknown, detail: string) {
    super('render 参数 ' + field + ' 非法：' + detail + '（收到 ' + describe(value) + '）')
    this.name = 'RenderConfigError'
    this.field = field
    this.value = value
    this.evidence = { code: this.code, field, value }
  }
}

function describe(value: unknown): string {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text.length > 120 ? text.slice(0, 120) + '…' : text
  } catch {
    return String(value)
  }
}

function reject(field: RenderConfigField, value: unknown, detail: string): never {
  throw new RenderConfigError(field, value, detail)
}

function asString(value: unknown): string {
  return value === undefined || value === null ? '' : String(value)
}

function asOptionalText(field: RenderConfigField, value: unknown, trim = true): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') reject(field, value, '只认字符串')
  if (!value.trim()) return null
  return trim ? value.trim() : value
}

function asPositiveInt(field: RenderConfigField, value: unknown, max: number): number {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : Number.NaN
  if (!Number.isFinite(numeric) || !Number.isInteger(numeric) || numeric < 1 || numeric > max)
    reject(field, value, '只认 1..' + max + ' 的整数')
  return numeric
}

function asResolution(value: unknown): [number, number] | null {
  if (value === undefined || value === null) return null
  if (!isArray(value) || value.length !== 2) reject('resolution', value, '只认 [width,height]')
  return [
    asPositiveInt('resolution', value[0], 65536),
    asPositiveInt('resolution', value[1], 65536),
  ]
}

function asSamples(value: unknown): number | null {
  if (value === undefined || value === null) return null
  return asPositiveInt('samples', value, 1_000_000)
}

/**
 * 帧区间：与 queue/job-args 的 frameRange 同口径（单帧 / "a-b" / [a,b]），但非法值 fail-closed。
 * 它不参与渲染参数落地，只用于让回执能算出**实际落盘文件**（并保住第一帧的语义）。
 */
function asFrames(value: unknown): [number, number] | null {
  if (value === undefined || value === null) return null
  let pair: unknown[]
  if (isArray(value) && value.length === 2) pair = value
  else if (typeof value === 'string' && value.includes('-')) pair = value.split('-').slice(0, 2)
  else pair = [value, value]
  const parsed = pair.map((item) => {
    if (typeof item === 'number') return item
    if (typeof item !== 'string' || !item.trim()) return Number.NaN
    return Number(item.trim())
  })
  if (parsed.some((frame) => !Number.isInteger(frame)))
    reject('frames', value, "只认整数帧号、'start-end' 或 [start,end]")
  return [parsed[0], parsed[1]]
}

function asDevice(value: unknown): string {
  if (value === undefined || value === null) return 'auto'
  if (typeof value !== 'string') reject('device', value, '只认 auto | gpu | cpu')
  const raw = value.trim().toLowerCase()
  if (!raw) return 'auto'
  if (!['auto', 'gpu', 'cpu'].includes(raw)) reject('device', value, '只认 auto | gpu | cpu')
  return raw
}

function asComputeDeviceType(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string')
    reject('compute_device_type', value, '只认 ' + COMPUTE_DEVICE_TYPES.join(' | '))
  const raw = value.trim().toUpperCase()
  if (!raw || raw === 'AUTO' || raw === 'DEFAULT') return ''
  if (!(COMPUTE_DEVICE_TYPES as readonly string[]).includes(raw))
    reject('compute_device_type', value, '只认 ' + COMPUTE_DEVICE_TYPES.join(' | '))
  // NONE 是合法值：不指定计算设备（回退 CPU）。四层（TS 白名单 / 校验 / Python / presenter）同口径。
  return normalizeComputeDeviceType(raw)
}

function asCamera(value: unknown): string | true | null {
  if (value === undefined || value === null) return null
  if (value === true) return true
  if (typeof value !== 'string') reject('camera', value, '只认 true 或相机对象名')
  return value.trim() ? value : null
}

/**
 * 显式媒体文件名（issue #90）：这些扩展名结尾时 output 是**文件**，不是目录。
 * 大小写不敏感；只列输出侧真的会写文件的常见格式（图片 + 视频）。
 */
export const RENDER_OUTPUT_FILE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.exr',
  '.tif',
  '.tiff',
  '.bmp',
  '.webp',
  '.tga',
  '.hdr',
  '.mp4',
  '.mkv',
  '.avi',
  '.mov',
] as const

/** 最后一个路径分隔符之后的文件名才是判断依据（目录名里的点不算扩展名）。 */
export function isExplicitRenderOutputFile(value: string): boolean {
  const base = String(value).split(/[\\/]/).pop() ?? ''
  const lower = base.toLowerCase()
  return RENDER_OUTPUT_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext))
}

/**
 * 旧 `renderPrelude` 的 output 规则：含 # 或已带分隔符就原样，否则补一个 path.sep。
 *
 * issue #90：显式媒体文件名（final_cycles.png）也原样 —— 补分隔符会让 Blender 建一个
 * 同名目录，落到 final_cycles.png/0001.png，回执却仍报 pass。
 */
export function legacyRenderOutput(value: unknown): string | null {
  if (!value) return null
  const out = asString(value)
  return out.includes('#') ||
    out.endsWith('/') ||
    out.endsWith('\\') ||
    isExplicitRenderOutputFile(out)
    ? out
    : out + path.sep
}

/**
 * 把 render 参数收成唯一配置对象；非法值立即抛错（fail-closed），不做"悄悄改成默认值"。
 * output 由调用方先解析（// → 绝对路径、模板补分隔符），这里保留旧的尾分隔符规则。
 */
export function buildRenderConfig(params: Record<string, unknown>): RenderConfig {
  if (!isRecord(params)) reject('config', params, '只认对象')
  return {
    version: RENDER_CONFIG_VERSION,
    engine: asOptionalText('engine', params.engine),
    engine_requested: String(params.engine ?? '').trim() !== '',
    resolution: asResolution(params.resolution),
    samples: asSamples(params.samples),
    device: asDevice(params.device),
    compute_device_type: asComputeDeviceType(params.compute_device_type),
    format: asOptionalText('format', params.format),
    output: legacyRenderOutput(asOptionalText('output', params.output, false)),
    frames: asFrames(params.frames),
    camera: asCamera(params.camera),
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

function errorMarker(code: string, field: string, message: string): string {
  const payload = JSON.stringify({ ok: false, code, field, failures: [{ field, message }] })
  return '    print("DSH_RENDER_ERROR " + ' + JSON.stringify(payload) + ', flush=True)'
}

/**
 * render 的唯一前置脚本：一个 JSON payload + 一次 apply_render_config 调用。
 *
 * 失败路径三层：Python 打印 DSH_RENDER_ERROR 并硬退出；Blender 侧 `--python-exit-code 1`
 * 把其它 Python 异常变成非零退出；队列执行器解析标记后直接把作业记为 failed
 * （即使 Blender 忽略异常仍 exit=0）。
 */
export function renderConfigPrelude(config: RenderConfig): string {
  const payloadLiteral = JSON.stringify(renderConfigPayload(config))
  const moduleLiteral = JSON.stringify(renderConfigModulePath())
  return [
    'import bpy, json as _dsh_rcjson, os as _dsh_rcos',
    '_dsh_render_config = _dsh_rcjson.loads(' + payloadLiteral + ')',
    '_dsh_render_config_py = ' + moduleLiteral,
    '_dsh_render_config_ns = {"__name__": "dsh_render_config", "__file__": _dsh_render_config_py}',
    'try:',
    '    with open(_dsh_render_config_py, encoding="utf-8") as _dsh_rcfh:',
    '        exec(compile(_dsh_rcfh.read(), _dsh_render_config_py, "exec"), _dsh_render_config_ns)',
    'except Exception as _dsh_rce:',
    errorMarker(
      'render_config_apply_failed',
      'config',
      '"%s: %s" % (type(_dsh_rce).__name__, str(_dsh_rce)[:300])',
    ),
    '    _dsh_rcos._exit(1)',
    '_dsh_render_prefs = None',
    '_dsh_render_prefs_error = None',
    'try:',
    '    _dsh_render_prefs = bpy.context.preferences.addons["cycles"].preferences',
    'except Exception as _dsh_rce:',
    '    _dsh_render_prefs_error = _dsh_rce',
    'try:',
    '    _dsh_render_receipt = _dsh_render_config_ns["apply_render_config"](_dsh_render_config, bpy.context.scene, bpy.data, bpy.app.version_string, tuple(bpy.app.version), _dsh_render_prefs, _dsh_render_prefs_error)',
    'except Exception as _dsh_rce:',
    errorMarker(
      'render_config_apply_failed',
      'config',
      '"%s: %s" % (type(_dsh_rce).__name__, str(_dsh_rce)[:300])',
    ),
    '    _dsh_rcos._exit(1)',
    'print("DSH_RENDER " + _dsh_rcjson.dumps(_dsh_render_receipt["applied"], ensure_ascii=False, default=str), flush=True)',
    'if not _dsh_render_receipt["ok"]:',
    '    print("DSH_RENDER_ERROR " + _dsh_rcjson.dumps({"ok": False, "code": _dsh_render_receipt["code"], ' +
      '"field": _dsh_render_receipt["field"], "failures": _dsh_render_receipt["failures"]}, ensure_ascii=False, default=str), flush=True)',
    '    _dsh_rcos._exit(1)',
  ].join(String.fromCharCode(10))
}

export interface RenderConfigFailure {
  ok: false
  code: string
  field: string
  failures: Array<{ field: string; message: string }>
}

/** 从 stdout 取最后一条 DSH_RENDER_ERROR（渲染前导的结构化失败标记）。 */
export function parseRenderConfigError(stdout: string): RenderConfigFailure | null {
  const matches = String(stdout || '').match(/^DSH_RENDER_ERROR (\{.*\})\r?$/gm)
  if (!matches || matches.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(
      matches[matches.length - 1].slice('DSH_RENDER_ERROR '.length),
    )
    if (!isRecord(parsed) || parsed.ok !== false) return null
    const failures = isArray(parsed.failures)
      ? parsed.failures.filter(isRecord).map((item) => ({
          field: String(item.field ?? 'config'),
          message: String(item.message ?? ''),
        }))
      : []
    return {
      ok: false,
      code: String(parsed.code || 'render_config_apply_failed'),
      field: String(parsed.field || failures[0]?.field || 'config'),
      failures,
    }
  } catch {
    return null
  }
}
