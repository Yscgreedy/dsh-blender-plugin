/**
 * render passes：depth / normal / object_index 的 manifest 协议与三态回执。
 *
 * 台账（issue #15）：`blender_job action=submit kind=render` 支持 `passes:["depth",...]`，
 * 每个 pass 只回一份 manifest（path / frame / resolution / dtype / value_range /
 * coord_space / unit / object_index_map）。**原始像素数组只落盘**：4K 深度的 float32 有
 * 800 万个数，塞进 tool response 既装不下也没人读，所以回执里只有路径与元数据。
 *
 * 分工（与 render channels 同构）：
 *   - 这里只做**参数/回执**（纯函数）：两段命令尾段、PASSES 标记解析、verdict 合成、repro；
 *   - manifest 的落盘/校验在 runtime/py/render/passes_impl/manifest.py（numpy，无 bpy 顶层 import）；
 *   - 三态判据放在 JS：Python 只报每个 pass 的 status/manifest/reason，判定集中一处。
 *
 * 三态（沿用 ChannelVerdict 语义，degraded ≠ 通过）：
 *   - pass：请求的每个 pass 都 status=ok 且 manifest 八项齐全；object_index 的映射非空；
 *   - degraded：缺 pass / 缺字段 / 映射空 / 未知 pass / 进程没回 PASSES 标记，一律带 reason；
 *   - fail：回执说 ok=false 且一个 manifest 都没拿到（采集整体没起来）—— 单点缺项不是 fail。
 */
import fs from 'node:fs'
import path from 'node:path'
import { isArray, isRecord } from '../foundation/json.js'
import { PY_ROOT } from '../paths.js'

const LF = String.fromCharCode(10)

/** pass 词表文件（与 render-channels.ts 读 channels.json 同构）。 */
export const PASS_VOCAB_FILE = path.join(PY_ROOT, 'py', 'render', 'passes_impl', 'passes.json')

/** manifest 八项（冻结）：JS 侧与 passes_impl/manifest.py 的 MANIFEST_FIELDS 逐项对拍。 */
export const PASS_MANIFEST_FIELDS = [
  'path',
  'frame',
  'resolution',
  'dtype',
  'value_range',
  'coord_space',
  'unit',
  'object_index_map',
] as const

/** 回执里最多允许出现的数组长度：manifest 的 resolution/value_range 是 2 元组，再长就是像素。 */
const MAX_INLINE_ARRAY = 16

/**
 * 允许的 pass 名（宿主面 invalid_params 的允许列表也取这一份）。
 *
 * 单一来源：`runtime/py/render/passes_impl/passes.json` —— manifest.py 读同一个文件。
 * 这里不再保留第二份字面量；读失败直接抛，缺文件/坏 JSON 是打包错误，不能静默退回空列表。
 */
export function loadPassNames(file: string = PASS_VOCAB_FILE): readonly string[] {
  const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!isArray(parsed) || parsed.length === 0) throw new Error('pass 词表损坏：' + file)
  const names: string[] = []
  for (const name of parsed) {
    if (typeof name !== 'string' || !name.trim()) throw new Error('pass 词表损坏：' + file)
    names.push(name)
  }
  return names
}

export const PASS_NAMES = loadPassNames()
export type PassStatus = 'ok' | 'skipped' | 'error'
/** 与 ChannelVerdict（render-channels.ts:40）同一套三态语义。 */
export type PassVerdict = 'pass' | 'degraded' | 'fail'

export interface PassManifest {
  path: string
  frame: number
  resolution: [number, number]
  dtype: string
  value_range: [number, number]
  coord_space: string
  unit: string
  object_index_map: Record<string, string> | null
  raster?: { full_resolution: [number, number]; origin: [number, number] } | null
}

export interface PassEntry {
  name: string
  status: PassStatus
  manifest: PassManifest | null
  reason: string | null
  /** manifest 缺了哪几项（status=ok 但字段不全时非空；这正是 degraded 的理由）。 */
  missing_fields: string[]
}

export interface PassEvidence extends Record<string, unknown> {
  requested: string[]
  passes: PassEntry[]
  missing: string[]
  unknown: string[]
  object_index_map: Record<string, string> | null
  object_index_map_size: number
  frame: number | null
  manifest_fields: string[]
  /** 被丢掉的大数组键名（没有内容）：证明像素没有混进回执。 */
  arrays_stripped: string[]
  passes_receipt: 'present' | 'missing' | 'malformed'
  reason: string | null
}

export interface PassReceipt extends Record<string, unknown> {
  verdict: PassVerdict
  passes: PassEntry[]
  evidence: PassEvidence
  repro: string
  summary?: string
}

/** 请求的 pass（去空白、去重、保序）；没有就是空数组（旧行为：不加尾段、不出回执）。 */
export function requestedPasses(params: Record<string, unknown>): string[] {
  const raw = params.passes
  const items = typeof raw === 'string' ? raw.split(',') : isArray(raw) ? raw : []
  const out: string[] = []
  for (const item of items) {
    const name = String(item ?? '').trim()
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

/** 请求里不在词表中的名字（未知 pass 不静默接受，回执要逐条点名）。 */
export function unknownPasses(requested: readonly string[]): string[] {
  return requested.filter((name) => !PASS_NAMES.includes(name))
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function finite(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function pairOf(value: unknown): [number, number] | null {
  if (!isArray(value) || value.length !== 2) return null
  const first = finite(value[0])
  const second = finite(value[1])
  if (first === null || second === null) return null
  return [first, second]
}

/** {1:"Cube"} / {"1":"Cube"} → {"1":"Cube"}；空表/非对象 → null（"没有映射"要说成没有）。 */
export function asIndexMap(raw: unknown): Record<string, string> | null {
  if (!isRecord(raw)) return null
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    const index = Number(key)
    const name = textOf(value)
    if (!Number.isInteger(index) || index < 0 || !name) continue
    out[String(index)] = name
  }
  return Object.keys(out).length > 0 ? out : null
}

function rasterPair(value: unknown): [number, number] | null {
  if (!isArray(value) || value.length !== 2) return null
  const [x, y] = value
  if (typeof x !== 'number' || typeof y !== 'number') return null
  return Number.isSafeInteger(x) && Number.isSafeInteger(y) && x >= 0 && y >= 0 ? [x, y] : null
}

function readRaster(
  raw: unknown,
  resolution: [number, number],
): NonNullable<PassManifest['raster']> | null {
  if (!isRecord(raw)) return null
  const full = rasterPair(raw.full_resolution)
  const origin = rasterPair(raw.origin)
  if (!full || !origin || !rasterPair(resolution) || resolution.some((size) => size === 0))
    return null
  if (origin[0] + resolution[0] > full[0] || origin[1] + resolution[1] > full[1]) return null
  return { full_resolution: full, origin }
}

/** manifest 校验：八项缺一就不算 manifest（补默认值正是把 degraded 洗成 pass 的那条路）。 */
export function readManifest(raw: unknown): { manifest: PassManifest | null; missing: string[] } {
  if (!isRecord(raw)) return { manifest: null, missing: [...PASS_MANIFEST_FIELDS] }
  const missing: string[] = []
  const file = textOf(raw.path)
  if (!file) missing.push('path')
  const frame = finite(raw.frame)
  if (frame === null) missing.push('frame')
  const resolution = pairOf(raw.resolution)
  if (!resolution) missing.push('resolution')
  const dtype = textOf(raw.dtype)
  if (!dtype) missing.push('dtype')
  const valueRange = pairOf(raw.value_range)
  if (!valueRange) missing.push('value_range')
  const coordSpace = textOf(raw.coord_space)
  if (!coordSpace) missing.push('coord_space')
  const unit = textOf(raw.unit)
  if (!unit) missing.push('unit')
  // object_index_map 这个**键**必须出现（值可以是 null）：整个字段漏掉就是缺项。
  if (!('object_index_map' in raw)) missing.push('object_index_map')
  if (missing.length === 0 && resolution && valueRange && frame !== null) {
    return {
      manifest: {
        path: file,
        frame,
        resolution,
        dtype,
        value_range: valueRange,
        coord_space: coordSpace,
        unit,
        object_index_map: asIndexMap(raw.object_index_map),
        ...('raster' in raw ? { raster: readRaster(raw.raster, resolution) } : {}),
      },
      missing: [],
    }
  }
  return { manifest: null, missing: missing.length > 0 ? missing : [...PASS_MANIFEST_FIELDS] }
}

function asEntry(raw: unknown): PassEntry | null {
  if (!isRecord(raw)) return null
  const name = textOf(raw.name) || textOf(raw.pass)
  if (!name) return null
  const status =
    raw.status === 'ok' || raw.status === 'skipped' || raw.status === 'error' ? raw.status : 'error'
  const read = raw.status === 'ok' ? readManifest(raw.manifest) : { manifest: null, missing: [] }
  return {
    name,
    status,
    manifest: read.manifest,
    reason: raw.reason === undefined || raw.reason === null ? null : String(raw.reason),
    missing_fields: read.missing,
  }
}

/** 递归找出超过 MAX_INLINE_ARRAY 的数组键名（只记名字，值一律丢掉）。 */
function bigArrays(value: unknown, prefix: string, out: string[], depth = 0): void {
  if (depth > 3 || !isRecord(value)) return
  for (const [key, item] of Object.entries(value)) {
    if (isArray(item)) {
      if (item.length > MAX_INLINE_ARRAY) out.push(prefix + key)
      continue
    }
    if (isRecord(item)) bigArrays(item, prefix + key + '.', out, depth + 1)
  }
}

interface VerdictInput {
  entries: PassEntry[]
  requested: string[]
  missing: string[]
  unknown: string[]
  objectIndexMap: Record<string, string> | null
  receiptState: 'present' | 'malformed'
}

/**
 * 三态判定：请求的 pass 缺任一项（没回 / 非 ok / manifest 缺字段）或 object_index_map 为空
 * 一律 degraded，并把缺什么写进 reason —— 绝不把"没采集"读成"通过"。
 */
function verdictOf(input: VerdictInput): { verdict: PassVerdict; reasons: string[] } {
  const reasons: string[] = []
  if (input.receiptState === 'malformed' && input.entries.length === 0) {
    return {
      verdict: 'fail',
      reasons: ['渲染进程报告 pass 采集整体失败（ok=false）且没有回任何 manifest'],
    }
  }
  for (const name of input.unknown)
    reasons.push('未知的 pass：' + name + '（允许：' + PASS_NAMES.join(' | ') + '）')
  for (const name of input.missing)
    reasons.push('缺少 pass：' + name + '（渲染进程没有回它的 manifest）')
  for (const entry of input.entries) {
    if (entry.status !== 'ok') {
      reasons.push(entry.name + ' ' + entry.status + '：' + (entry.reason || '没有给出原因'))
      continue
    }
    if (!entry.manifest)
      reasons.push(
        entry.name + ' 的 manifest 缺字段：' + (entry.missing_fields.join(',') || '未知'),
      )
  }
  if (
    input.requested.includes('object_index') &&
    (!input.objectIndexMap || Object.keys(input.objectIndexMap).length === 0)
  )
    reasons.push('object_index_map 为空或缺失：object_index 的整数值无法还原成对象名')
  if (input.receiptState === 'malformed') reasons.push('PASSES 回执标注 ok=false（见 error）')
  return { verdict: reasons.length > 0 ? 'degraded' : 'pass', reasons }
}

function jsonLiteral(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (isArray(value)) return '[' + value.map(jsonLiteral).join(',') + ']'
  if (isRecord(value)) return JSON.stringify(value)
  return JSON.stringify(String(value))
}

/** 复现命令：同一组参数再 submit 一次（回执里能直接抄）。 */
export function passRepro(params: Record<string, unknown>): string {
  const order = [
    'file',
    'frames',
    'resolution',
    'samples',
    'engine',
    'device',
    'compute_device_type',
    'format',
    'camera',
    'output',
    'outdir',
    'passes',
  ]
  const parts = ['action="submit"', 'kind="render"']
  for (const key of order) {
    const value = params[key]
    if (value === undefined || value === null || String(value).trim() === '') continue
    parts.push(key + '=' + jsonLiteral(value))
  }
  if (!parts.some((p) => p.startsWith('passes=')))
    parts.push('passes=' + jsonLiteral(requestedPasses(params)))
  return 'blender_job(' + parts.join(', ') + ')'
}

/**
 * 尾段脚本：按 __file__ 定位 passes_impl/capture.py 并 exec（不登记 modules.json），
 * 跑指定入口后打印一条标记。异常也要打印标记，否则"作业过了却没有任何证据"。
 * capture.py 负责 bpy 武装/原始 EXR 读回，再委托 manifest.py 落盘与收集；
 * 没装 Blender 或采集武装失败时它如实留空产物，JS 侧判 degraded。
 */
function manifestTail(entry: string, spec: Record<string, unknown>, tag: string): string[] {
  const file = path.join(PY_ROOT, 'py', 'render', 'passes_impl', 'capture.py')
  const script = [
    'import json as _dsh_pjson',
    '_dsh_passes_py = ' + JSON.stringify(file),
    '_dsh_passes_spec = _dsh_pjson.loads(' + JSON.stringify(JSON.stringify(spec)) + ')',
    'try:',
    '    _dsh_pns = {"__name__": "dsh_render_passes", "__file__": _dsh_passes_py}',
    '    with open(_dsh_passes_py, encoding="utf-8") as _dsh_pfh:',
    '        exec(compile(_dsh_pfh.read(), _dsh_passes_py, "exec"), _dsh_pns)',
    '    _dsh_pres = _dsh_pns["' + entry + '"](_dsh_passes_spec)',
    'except Exception as _dsh_pe:',
    '    _dsh_pres = {"ok": False, "passes": [],',
    '                 "error": "%s: %s" % (type(_dsh_pe).__name__, str(_dsh_pe)[:300])}',
    'print("' +
      tag +
      ' " + _dsh_pjson.dumps(_dsh_pres, ensure_ascii=False, default=str), flush=True)',
  ].join(LF)
  return ['--python-expr', script]
}

/** 从作业参数解析帧范围 [start, end]；未指定则返回 null（由 Python 侧读 sc.frame_current）。 */
function passFramesOf(params: Record<string, unknown>): [number, number] | null {
  const raw = params.frames
  if (isArray(raw) && raw.length === 2) {
    const a = finite(raw[0])
    const b = finite(raw[1])
    if (a !== null && b !== null) return [Math.trunc(a), Math.trunc(b)]
  }
  if (typeof raw === 'string' && raw.includes('-')) {
    const [a, b] = raw.split('-')
    const start = finite(a)
    const end = finite(b)
    if (start !== null && end !== null) return [Math.trunc(start), Math.trunc(end)]
  }
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const single = finite(raw)
    if (single !== null) return [Math.trunc(single), Math.trunc(single)]
  }
  return null
}

function passSpec(params: Record<string, unknown>, passes: string[], outdir: string | null) {
  const frames = passFramesOf(params)
  const spec: Record<string, unknown> = { passes, outdir, file: params.file ?? null }
  if (frames) spec.frames = frames
  return spec
}

/** 渲染前尾段：-a 之前追加，让渲染进程知道本次要哪几个 pass、产物落在哪。 */
export function passesPreRender(params: Record<string, unknown>, outdir: string | null): string[] {
  const passes = requestedPasses(params)
  if (passes.length === 0) return []
  return manifestTail('prepare_passes', passSpec(params, passes, outdir), 'PASSES_PLAN')
}

/** 渲染后尾段：-a 之后追加，把已落盘的 pass 产物折成 PASSES 回执（像素不进回执）。 */
export function passesPostlude(params: Record<string, unknown>, outdir: string | null): string[] {
  const passes = requestedPasses(params)
  if (passes.length === 0) return []
  return manifestTail('run_passes', passSpec(params, passes, outdir), 'PASSES')
}

/** 从 stdout 里取最后一条 `TAG {json}` 标记（渲染进程的唯一结构化出口）。 */
function lastMarker(stdout: string, tag: string): unknown {
  const re = new RegExp('^' + tag + ' (\\{.*\\})\\r?$', 'gm')
  const matches = String(stdout || '').match(re)
  if (!matches || matches.length === 0) return undefined
  const last = matches[matches.length - 1].slice(tag.length + 1)
  try {
    return JSON.parse(last)
  } catch {
    return undefined
  }
}

/** 从 stdout 里取最后一条 `PASSES {json}` 标记。 */
export function parsePassMarker(stdout: string): unknown {
  return lastMarker(stdout, 'PASSES')
}

/** 从 stdout 里取最后一条 `PASSES_PLAN {json}` 标记（渲染前尾段的回执）。 */
export function parsePassPlanMarker(stdout: string): unknown {
  return lastMarker(stdout, 'PASSES_PLAN')
}

/** 作业 stdout → 回执：先取 PASSES 标记再折成回执；没请求 pass 时返回 null（旧作业不变）。 */
export function passReceiptFor(
  params: Record<string, unknown>,
  stdout: string,
): PassReceipt | null {
  return passReceiptFrom(parsePassMarker(stdout), params)
}

function emptyEvidence(
  requested: string[],
  unknown: string[],
  reason: string,
  receipt: 'missing' | 'malformed',
): PassEvidence {
  return {
    requested,
    passes: [],
    missing: requested,
    unknown,
    object_index_map: null,
    object_index_map_size: 0,
    frame: null,
    manifest_fields: [...PASS_MANIFEST_FIELDS],
    arrays_stripped: [],
    passes_receipt: receipt,
    reason,
  }
}

/** PASSES 标记 → 回执（verdict / 每 pass manifest / 证据 / repro）。没请求 pass 时返回 null。 */
export function passReceiptFrom(
  payload: unknown,
  params: Record<string, unknown>,
): PassReceipt | null {
  const requested = requestedPasses(params)
  if (requested.length === 0) return null
  const repro = passRepro(params)
  const unknown = unknownPasses(requested)
  if (!isRecord(payload)) {
    return {
      verdict: 'degraded',
      passes: [],
      evidence: emptyEvidence(
        requested,
        unknown,
        '渲染进程没有输出 PASSES 标记 —— 没有证据不等于 pass 都落盘了',
        'missing',
      ),
      repro,
    }
  }
  const arraysStripped: string[] = []
  bigArrays(payload, '', arraysStripped)
  const rawEntries = isArray(payload.passes) ? payload.passes : []
  // 每个 pass 条目单独扫一遍：manifest 里混进来的像素数组同样只记名字、不留内容。
  for (const raw of rawEntries) bigArrays(raw, 'passes[].', arraysStripped)
  const entries = rawEntries.map(asEntry).filter((entry): entry is PassEntry => entry !== null)
  const fromEntries = entries.reduce<Record<string, string> | null>((found, entry) => {
    if (found) return found
    if (entry.manifest && entry.manifest.object_index_map) return entry.manifest.object_index_map
    return null
  }, null)
  const objectIndexMap = asIndexMap(payload.object_index_map) || fromEntries
  const missing = requested.filter((name) => !entries.some((entry) => entry.name === name))
  const receiptState = payload.ok === false ? 'malformed' : 'present'
  const { verdict, reasons } = verdictOf({
    entries,
    requested,
    missing,
    unknown,
    objectIndexMap,
    receiptState,
  })
  const evidence: PassEvidence = {
    requested,
    passes: entries,
    missing,
    unknown,
    object_index_map: objectIndexMap,
    object_index_map_size: objectIndexMap ? Object.keys(objectIndexMap).length : 0,
    frame: finite(payload.frame),
    manifest_fields: [...PASS_MANIFEST_FIELDS],
    arrays_stripped: arraysStripped,
    passes_receipt: receiptState,
    reason: reasons.length > 0 ? reasons.join('; ') : null,
    ...(payload.error === undefined ? {} : { error: String(payload.error) }),
  }
  const summary = textOf(payload.summary)
  return { verdict, passes: entries, evidence, repro, ...(summary ? { summary } : {}) }
}
