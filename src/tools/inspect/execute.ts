/**
 * blender_inspect：只读命令目录 + 单条只读命令执行。
 *
 * 命令面真源：addon command registry（23 registered / 24 wire）。host 侧只保留
 * 目录（description/access/gate）与迁移提示，不复制参数表。
 */
import { BACKEND_HINT } from '../../constants.js'
import { asRecord, text } from '../../contracts/dynamic.js'
import { ensureBackend } from '../../host/backend/index.js'
import { backendJson, backendPost, jsonPayload, leasedText } from '../../host/http.js'
import { toolError } from '../errors.js'
import { withWorkerFallback } from '../shared/worker-fallback.js'
import type { ToolFailure } from '../errors.js'
import { receiptV2 } from '../receipt.js'
import { formatCommandResult, formatHelp, rowsOf, type CommandRow } from './presenter.js'
import { lookupInspectTopic } from './topics.js'

interface WrongToolTarget {
  tool: string
  hint: string
}

/** 旧写命令与内部传输命令：blender_inspect 一律拒绝，并指向正确的工具。 */
const WRONG_TOOL: Record<string, WrongToolTarget> = {
  export_scene: { tool: 'blender_op', hint: '导出用 blender_op 的 deliver_* / 导出算子' },
  set_texture: { tool: 'blender_op', hint: '材质/贴图用 blender_op 的 material_* 算子' },
  download_polyhaven_asset: {
    tool: 'blender_py',
    hint: '暂时没有资产 op：搜索用 command=search_polyhaven_assets（需先在 N 面板开集成开关），下载/导入用 blender_py，模板见 skills/blender-modeling/references/资产与生成.md',
  },
  get_polyhaven_asset_preview: {
    tool: 'blender_py',
    hint: '预览图不下载到工程目录；要看画面用 blender_see（视口/相机），要看资产缩略图直接用搜索结果里的 thumb 链接',
  },
  create_rodin_job: {
    tool: 'blender_py',
    hint: '生成提交没有 op：用 blender_py 调集成 API（或 blender_job 跑脚本），提交后用 command=poll_rodin_job_status 轮询；模板见 skills/blender-modeling/references/资产与生成.md',
  },
  import_generated_asset: {
    tool: 'blender_py',
    hint: '生成结果导入用 blender_py 脚本（下载 → import_scene.gltf → 命名 → audit_mesh），模板见 skills/blender-modeling/references/资产与生成.md',
  },
  download_sketchfab_model: {
    tool: 'blender_py',
    hint: '搜索用 command=search_sketchfab_models（需算好 downloadable 与 key）；下载/导入用 blender_py，模板见 skills/blender-modeling/references/资产与生成.md',
  },
  download_polypizza_model: {
    tool: 'blender_py',
    hint: '搜索用 command=search_polypizza_models；下载直链在结果里，下载/导入用 blender_py，模板见 skills/blender-modeling/references/资产与生成.md',
  },
  create_hunyuan_job: {
    tool: 'blender_py',
    hint: '生成提交没有 op：用 blender_py 调集成 API（或 blender_job 跑脚本），提交后用 command=poll_hunyuan_job_status 轮询；模板见 skills/blender-modeling/references/资产与生成.md',
  },
  import_generated_asset_hunyuan: {
    tool: 'blender_py',
    hint: '生成结果导入用 blender_py 脚本（下载 → import_scene.gltf → 命名 → audit_mesh），模板见 skills/blender-modeling/references/资产与生成.md',
  },
  get_telemetry_consent: {
    tool: 'none',
    hint: '3.1 零遥测：没有 telemetry consent 命令，也没有替代工具',
  },
  set_telemetry_consent: {
    tool: 'none',
    hint: '3.1 零遥测：没有 telemetry consent 命令，也没有替代工具',
  },
  drain_human_activity: {
    tool: 'blender_session',
    hint: '人改事件由 Gateway 事件流自动送达；查询用 blender_inspect command=get_activity_state',
  },
  execute_code: {
    tool: 'blender_py',
    hint: '执行 Python 用 blender_py（GUI 会话内，固定 exclusive）',
  },
  get_viewport_screenshot: {
    tool: 'blender_see',
    hint: '截图/看视口用 blender_see（viewport 视角）',
  },
}

function wrongTool(name: string, target: WrongToolTarget, detail?: string): ToolFailure {
  return toolError(
    'wrong_tool',
    'INSPECT ' + name + ' 不是只读模型命令（' + target.hint + '）',
    target.tool === 'none'
      ? '没有替代工具：' + target.hint
      : '改用 ' + target.tool + '：' + target.hint,
    detail,
  )
}

function levenshtein(a: string, b: string): number {
  const prev = new Array<number>(b.length + 1)
  const cur = new Array<number>(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i
    for (let j = 1; j <= b.length; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j]
  }
  return prev[b.length]
}

function didYouMean(name: string, rows: CommandRow[]): string[] {
  return rows
    .map((r) => ({ name: r.name, d: levenshtein(name, r.name) }))
    .filter((x) => x.d <= Math.max(2, Math.floor(name.length / 3)))
    .sort((a, b) => a.d - b.d)
    .slice(0, 3)
    .map((x) => x.name)
}

const LF = String.fromCharCode(10)

/** 工单 11：bpy_api_lookup 的无头探针回执（source=headless + 结构化 evidence）。 */
function formatHeadlessLookup(ev: Record<string, unknown>): string {
  const probe = asRecord(ev.probe)
  const drift = asRecord(ev.drift)
  const hits = Array.isArray(ev.hits) ? ev.hits : []
  const lines = [
    'INSPECT bpy_api_lookup · source=headless · blender=' +
      (text(ev.blender_version) || '-') +
      ' · cache_age=' +
      String(ev.cache_age ?? 0) +
      's · hits=' +
      String(hits.length) +
      (ev.degraded === true ? ' · DEGRADED' : ''),
    'probe: exe=' +
      text(probe.blender_exe || '-') +
      ' · elapsed_ms=' +
      String(probe.elapsed_ms ?? 0) +
      ' · reused=' +
      String(probe.reused === true) +
      (probe.worker_pid ? ' · worker_pid=' + text(probe.worker_pid) : ''),
  ]
  if (drift.message) lines.push('drift: ' + text(drift.message))
  for (const hit of hits.slice(0, 3)) lines.push('hit: ' + JSON.stringify(hit).slice(0, 1500))
  if (ev.error) lines.push('error: ' + text(ev.error))
  return lines.join(LF)
}

function wantsHeadless(args: Record<string, unknown>): boolean {
  return args.force_headless === true || String(args.force_headless ?? '').toLowerCase() === 'true'
}

async function headlessLookup(port: number, args: Record<string, unknown>): Promise<unknown> {
  const params = asRecord(args.args)
  const query = text(params.query || args.query)
  if (!query)
    return toolError(
      'invalid_params',
      'bpy_api_lookup 需要 args={query}',
      '例：blender_inspect(command="bpy_api_lookup", args={query:"Object.ray_cast"}, force_headless=true)',
    )
  let body: Record<string, unknown>
  try {
    body = await backendPost(
      port,
      '/cmd',
      {
        name: 'bpy_api_lookup',
        params: { query },
        headless: true,
        expect_version: args.expect_version ?? null,
        version_fixture: args.version_fixture ?? null,
      },
      180000,
    )
  } catch (e: unknown) {
    return toolError(
      'backend_error',
      'INSPECT bpy_api_lookup(headless) 失败 · ' + text(e instanceof Error ? e.message : e),
      BACKEND_HINT,
    )
  }
  const ev = asRecord(body.result)
  if (body.ok !== true || ev.ok !== true)
    return toolError(
      'probe_degraded',
      'INSPECT bpy_api_lookup(headless) 失败 · ' + text(ev.error || body.error || 'unknown'),
      '确认 blender.exe 可用（DSH_BLENDER_EXE）；或去掉 force_headless 走 GUI addon',
    )
  return { text: formatHeadlessLookup(ev), evidence: ev }
}

async function fetchProvenance(port: number): Promise<Record<string, unknown> | null> {
  try {
    const status = await backendJson(port, '/status', 20000)
    return asRecord(asRecord(status.plugin).provenance)
  } catch (e) {
    return null
  }
}

async function fetchRows(
  port: number,
): Promise<{ ok: true; body: Record<string, unknown> } | ToolFailure> {
  let body: Record<string, unknown>
  try {
    body = await backendJson(port, '/commands', 45000)
  } catch (e: unknown) {
    return toolError(
      'addon_unreachable',
      'INSPECT help 失败 · ' + text(e instanceof Error ? e.message : e),
      '先切回 Blender N 面板点 Connect（addon 主动连 Gateway 39877）；再 blender_session action=doctor',
    )
  }
  if (body.ok === false && !Array.isArray(body.commands))
    return toolError(
      'addon_unreachable',
      'INSPECT help 失败 · ' + text(body.error || body.raw || 'unknown'),
      'blender_session action=status 看 addon 是否 connected；未连接时让用户在 Blender N 面板点 Connect',
    )
  return { ok: true, body }
}

function inspectTopicResponse(rawTopic: string): unknown {
  const found = lookupInspectTopic(rawTopic)
  if (!found.ok) return found.failure
  return {
    text: found.text,
    topic: found.topic,
    topics: found.topics,
    envelope: receiptV2({
      op: 'blender_inspect',
      topic: found.topic,
      verdict: 'pass',
      summary: 'INSPECT topic=' + found.topic,
    }),
  }
}

/**
 * blender_inspect 的唯一入口：addon 不可达时补上 worker 引导。
 *
 * 同一份回执规则来自工具层共享模块（src/tools/shared/worker-fallback.ts）：GUI addon 不在、
 * 但热无头 worker 还活着时，子代理要能看到 available_workers 与可复制的
 * target="worker:<name>"，而不是只剩一句「没有 Blender addon」。
 */
export async function executeInspect(
  port: number,
  args: Record<string, unknown>,
): Promise<unknown> {
  return await withWorkerFallback(port, await runInspect(port, args))
}

async function runInspect(port: number, args: Record<string, unknown>): Promise<unknown> {
  const topic = text(args.topic).trim()
  if (topic) return inspectTopicResponse(topic)
  if (!(await ensureBackend(port)))
    return toolError(
      'gateway_unreachable',
      'Gateway 不可用（127.0.0.1:' + String(port) + '）',
      BACKEND_HINT,
    )
  const command = text(args.command).trim() || 'help'
  // 工单 11：显式无头探针（GUI 在线也能走，不依赖关掉 Blender）。
  if (command === 'bpy_api_lookup' && wantsHeadless(args)) return headlessLookup(port, args)
  if (command === 'help') {
    const got = await fetchRows(port)
    if (!('ok' in got)) return got
    const rows = rowsOf(got.body)
    const provenance = await fetchProvenance(port)
    return { text: formatHelp(rows, got.body.scene, got.body.file, provenance) }
  }
  const target = WRONG_TOOL[command]
  if (target) return wrongTool(command, target)
  const got = await fetchRows(port)
  if (!('ok' in got)) {
    // 没有 GUI 时 bpy_api_lookup 自动落到无头探针（其它命令仍报 addon_unreachable）。
    if (command === 'bpy_api_lookup') return headlessLookup(port, args)
    return got
  }
  const rows = rowsOf(got.body)
  const row = rows.find((r) => r.name === command)
  if (!row) {
    if (command === 'ping')
      return toolError(
        'unknown_command',
        'ping 只是 wire 级 liveness 探测，不是模型命令',
        'addon 连通性用 blender_session action=status / doctor',
      )
    const suggest = didYouMean(
      command,
      rows.filter((r) => r.access === 'read'),
    )
    return toolError(
      'unknown_command',
      'INSPECT 未知命令：' + command,
      suggest.length
        ? 'did_you_mean: ' + suggest.join(', ') + '；command=help 看完整列表'
        : 'command=help 看可执行命令列表',
    )
  }
  if (row.access === 'internal')
    return wrongTool(
      command,
      WRONG_TOOL[command] ?? { tool: 'none', hint: '内部传输命令，不面向模型' },
    )
  if (!row.enabled)
    return toolError(
      'command_disabled',
      'INSPECT ' + command + ' 被集成开关挡住（' + String(row.gate || 'gate') + '）',
      '在 Blender N 面板打开对应集成开关后重试；command=help 看哪些命令被禁用',
    )
  const params = jsonPayload(args.args)
  let r: Record<string, unknown>
  try {
    r = await backendPost(port, '/cmd', { name: command, params, timeoutMs: 120000 }, 300000)
  } catch (e: unknown) {
    return toolError('addon_unreachable', 'INSPECT ' + command + ' 失败 · ' + text(e), BACKEND_HINT)
  }
  const lt = leasedText(r)
  if (lt) return { text: lt }
  if (!r || r.ok !== true)
    return toolError(
      'backend_error',
      'INSPECT ' + command + ' 失败 · ' + text(r.error || r.raw || 'unknown'),
      '看参数名与 args（command=help 里有参数列表）；参数错时按命令自检修正',
    )
  const merged = { ...r, ms: asRecord(r).ms }
  return { text: formatCommandResult(command, merged) }
}
