import type { IncomingMessage, ServerResponse } from 'node:http'
import { objArg } from './ports.js'
import type { EngineSurface } from '../../core/engine/types.js'
import type { RouteKitPort } from './ports.js'

/** 会话视图只读一面：list + findForCaller（SessionRecord 只用于 userGuiClaim）。 */
interface HealthSessionPort {
  list(): Array<Record<string, unknown>>
  findForCaller(c: CallerIdentity): SessionRecord | null
}

/**
 * /health、/status、/doctor、/launch 的可见面。
 * 这四个 handler 共用一份 E（视图彼此复用 helper），所以按"需要什么就声明什么"收窄，
 * 而不是拆成四个文件再造一个共享模块。
 */
type HealthRouteDeps = RouteKitPort & {
  PORT: number
  engine: Pick<EngineSurface, 'addon' | 'doctor' | 'metrics' | 'status' | 'worker'>
  engineProvenance: (opts?: unknown) => unknown
  describeConfig: (over?: { port?: number | string }) => Record<string, unknown>
  leaseView: () => unknown
  reqCounts: Map<string, number>
  rttView: () => Record<string, unknown>
  addon?: unknown
  gatewayOwner?: () => unknown
  jobQueue?: unknown
  sessionRegistry: HealthSessionPort
}
import { errorMessage, errorField } from '../../foundation/json.js'
import { HOST_DIR, PLUGIN_VERSION } from '../../foundation/evidence.js'
import { HOST_MANIFEST_ENV, hostLayerSnapshot } from '../../foundation/layers.js'
import type { LayerSnapshot } from '../../foundation/layers.js'
import { hotReloadView } from '../../core/hot-reload.js'
import { readReloadState } from '../../core/reload-state.js'
import { blenderExeInfo } from '../../blender-exe.js'
import { collectLocalEvidence } from '../../core/local-evidence.js'
import type { CollectOptions, LocalEvidence } from '../../core/local-evidence.js'
import { gatewayInstances } from '../../transport/addon-ws.js'
import { currentCaller } from '../caller.js'
import { userGuiClaim } from '../../core/sessions/display-gate.js'
import type { UserGuiClaim } from '../../core/sessions/display-gate.js'
import type { CallerIdentity, SessionRecord } from '../../core/sessions/types.js'

/**
 * 4a：宿主层快照的 HTTP 边界取法。
 *
 * 清单路径在这里从 env 读一次并**显式**传给 foundation —— 不再让 foundation 自己在深处发现
 * （R3 的隐式环境契约就断在这一行）。root 仍给本进程的宿主层根：共享目录里可能是别人的清单。
 */
export function hostLayerAtEdge(): LayerSnapshot {
  return hostLayerSnapshot({ root: HOST_DIR, manifestPath: process.env[HOST_MANIFEST_ENV] || '' })
}

/** provenance 单点取值：/health 与 /status 都要，坏了只降级不炸响应。 */
function provenanceOf(
  fn: (opts?: unknown) => unknown,
  opts: Record<string, unknown> = {},
): Record<string, unknown> {
  try {
    return objArg(fn(opts))
  } catch (e) {
    return { verdict: 'unknown', error: errorMessage(e) }
  }
}

/** H5：队列里被标 lost 的作业（最多 5 条，字段精简成"丢了什么"）。 */
function lostJobsOf(queue: unknown): Array<Record<string, unknown>> {
  try {
    const list = (queue as { list?: (filter?: unknown) => unknown } | null)?.list
    const rows = typeof list === 'function' ? list.call(queue, {}) : []
    if (!Array.isArray(rows)) return []
    return rows
      .filter((row) => objArg(row).lost === true)
      .slice(-5)
      .map((row) => {
        const job = objArg(row)
        return {
          id: job.id ?? null,
          kind: job.kind ?? null,
          state: job.state ?? null,
          finishedAt: job.finishedAt ?? null,
          lostReason: job.lostReason ?? null,
        }
      })
  } catch {
    return []
  }
}

/**
 * /status 的 payload（H7 版本自证 + H1 两层 provenance + H3 热更边界）。
 *
 * 为什么单独成函数：createHealthRoutes 是**路由表**（一行一个 handler），payload 是另一种职责；
 * 混在一起时它已经顶到 function-budget 的 120 行硬限。字段顺序 = 契约顺序，别重排。
 */
function statusPayload(
  E: HealthRouteDeps,
  prov: Record<string, unknown>,
  s: Record<string, unknown>,
  m: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ok: true,
    // H7：顶层版本自证。旧版只能从 provenance.pluginVersion 摸，脚本一步到位读不到。
    pluginVersion: PLUGIN_VERSION,
    // 宿主进程装载的 lib/index.js 版本 —— Gateway 看不到宿主进程，由宿主面合并
    // （blender_session action=status 会补）；直连 /status 时是 null + versions.note 说明。
    hostModuleVersion: null,
    // Gateway 自报（= 本进程装载的那一代）
    runtimeVersion: PLUGIN_VERSION,
    // H1：宿主层（宿主装载清单）+ 运行时层的合成自证（与 plugin.provenance 同一份，顶层直读）
    provenance: prov,
    // H3：热更边界声明（能热更什么 / 什么必须重启）+ H2 的**读侧**：
    // lastReload 是 DSH_BLENDER_WORKDIR/state/last-reload.json 的原样投影（两段式：
    // 旧宿主写 pending/pidBefore，新一代宿主补 pidAfter/verdict）。以前只写不读，
    // /status.hotReload.lastReload 恒 null —— 下游只能去 %TEMP% 翻文件。
    hotReload: { ...hotReloadView(), lastReload: readReloadState() },
    region: s.region,
    // 顶层镜像：status 不需要去 region 里翻；老 presenter/老 agent 也能直读。
    runtimeModules: objArg(objArg(s.region).runtime_modules),
    // statusView 已经把 addon 失败收进 addonError；路由必须透出，否则
    // presenter 的 addonError / addon_unresponsive 判定在生产里是死代码。
    addonError: s.addonError || null,
    readiness: s.readiness || null,
    plugin: s.plugin || null,
    versions: {
      plugin: PLUGIN_VERSION,
      hostModule: null,
      runtime: PLUGIN_VERSION,
      note:
        'plugin=磁盘构建版本 · runtime=Gateway 自报 · hostModule=宿主进程装载的 lib/index.js（' +
        '只有宿主面能填：blender_session action=status / action=reload）——三者一致且 verdict=current 才算换干净',
    },
    runs: s.runs || [],
    jobs: s.jobs || [],
    // H5：上一个 Gateway 换代时丢掉的作业（lost=true）。进程没了、记录还在 ——
    // /status 必须自己说出来，否则调用者面对 status=unknown 只能猜。
    jobsLost: lostJobsOf(E.jobQueue),
    ledger: s.ledger || null,
    stats: E.stats,
    metrics: m,
    // P2-9：实际被 spawn 的 blender.exe 与版本（"headless 跑 5.2、GUI 是 5.3" 这类差异必须可见）
    blender: blenderExeInfo(),
    diagnosis: m.lastError && m.lastDiagnosis ? m.lastDiagnosis : null,
  }
}

/** 查询串里的真值：1/true/yes 都算（工单 6 注入点用它，别要求用户记大小写）。 */
function truthy(v: string | null | undefined): boolean {
  return v === '1' || v === 'true' || v === 'yes'
}

/** 实机证据的短 TTL：netstat/tasklist 是百毫秒级子进程，2s 内的并发/连发请求复用同一份现场。 */
export const EVIDENCE_CACHE_TTL_MS = 2000

export type EvidenceCollector = (opts: CollectOptions) => Promise<LocalEvidence>

export interface EvidenceLoaderOptions {
  ttlMs?: number
  /** 测试注入：默认实机扫描 collectLocalEvidence。 */
  collect?: EvidenceCollector
  /** 测试注入：默认 Date.now。 */
  now?: () => number
}

export interface EvidenceLoader {
  load: EvidenceCollector
  /** 丢弃缓存与 in-flight（单测之间不串扰）。 */
  reset: () => void
}

/** 缓存键：端口 + 归属上下文（worker 列表 / addon 连接态）不同就是不同的现场。 */
function evidenceKey(opts: CollectOptions): string {
  return JSON.stringify([
    opts.gatewayPort ?? null,
    opts.workerPort ?? null,
    opts.legacyPort ?? null,
    opts.gatewayPid ?? null,
    opts.addonConnected === true,
    opts.workerPids ?? null,
    opts.guiPids ?? null,
  ])
}

/**
 * 本地证据加载器：短 TTL + single-flight。
 * 并发请求共用同一个 in-flight Promise（只起一轮 netstat/tasklist）；
 * probeFixture 是诱饵回放，永远**绕过**缓存，保证每次回放都新鲜。
 */
export function createEvidenceLoader(options: EvidenceLoaderOptions = {}): EvidenceLoader {
  const ttlMs = typeof options.ttlMs === 'number' ? options.ttlMs : EVIDENCE_CACHE_TTL_MS
  const collect = options.collect || collectLocalEvidence
  const now = options.now || Date.now
  const cache = new Map<string, { at: number; value: LocalEvidence }>()
  const inflight = new Map<string, Promise<LocalEvidence>>()
  const reset = (): void => {
    cache.clear()
    inflight.clear()
  }
  const load: EvidenceCollector = (opts) => {
    if (opts.probeFixture) return collect(opts)
    const key = evidenceKey(opts)
    const hit = cache.get(key)
    if (hit && now() - hit.at < ttlMs) return Promise.resolve(hit.value)
    const pending = inflight.get(key)
    if (pending) return pending
    const run = collect(opts)
      .then((value) => {
        cache.set(key, { at: now(), value })
        return value
      })
      .finally(() => inflight.delete(key))
    inflight.set(key, run)
    return run
  }
  return { load, reset }
}

/**
 * 工单 6：/status?evidence=1[&probeFixture=…]。
 * 默认**不扫**（tasklist/netstat 是百毫秒级，不该塞进 status 热路径）；list 与 doctor 显式要。
 */
async function evidenceFor(
  url: URL | undefined,
  gatewayPort: number,
  load: EvidenceCollector,
  extra: {
    workerPids?: Array<number | { pid?: number; port?: number }>
    addonConnected?: boolean
  } = {},
): Promise<Record<string, unknown> | null> {
  const q = url?.searchParams
  if (!q) return null
  const fixture = q.get('probeFixture') || q.get('probe_fixture')
  if (fixture)
    return (await load({
      gatewayPort,
      probeFixture: fixture,
      ...extra,
    })) as unknown as Record<string, unknown>
  if (!truthy(q.get('evidence') || q.get('evidenceOnly') || q.get('localEvidence'))) return null
  return (await load({ gatewayPort, ...extra })) as unknown as Record<string, unknown>
}

/**
 * worker 注册表里活着的 pid + 真实端口（工单 6d）。
 * 反馈 7: reporting only pids made every worker inherit the default port 9879.
 */
function workerPidsOf(engine: {
  worker?: { list?: () => Array<Record<string, unknown>> }
}): Array<{ pid: number; port?: number }> {
  try {
    const rows = engine.worker?.list?.() || []
    return rows
      .filter((w) => w.alive === true)
      .map((w) => {
        const pid = Number(w.pid)
        const port = Number(w.port)
        return Number.isInteger(port) && port > 0 ? { pid, port } : { pid }
      })
      .filter((row) => Number.isInteger(row.pid) && row.pid > 0)
  } catch {
    return []
  }
}

/**
 * 工单 6 的 /doctor 注入点（工单里的键必须真能激活）：
 *   forceNoAddon=1 / force_no_addon=1 → 不看 addon 也出诊断（工具参数 forceNoAddon=true 同义）
 *   probeFixture=<path> → 用诱饵 fixture 回放端口证据（6c）
 *
 * 其它 P11 的注入键（版本漂移自证）走 P11 自己的差异面，不在这一份补丁里。
 */
function doctorOptions(url: URL | undefined): Record<string, unknown> {
  const q = url?.searchParams
  const forceNoAddon = truthy(q?.get('forceNoAddon') || q?.get('force_no_addon') || null)
  return {
    forceNoAddon,
    probeFixture: q?.get('probeFixture') || q?.get('probe_fixture') || null,
  }
}

/** local_evidence.sessions 的投影（未认领时长度 0；字段与 list 行一致）。 */
function sessionBriefs(E: HealthRouteDeps): unknown[] {
  try {
    return E.sessionRegistry.list().map((row) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      instanceId: row.instanceId || null,
    }))
  } catch {
    return []
  }
}

/**
 * 0 会话文案要用的「addon 在不在 + 可粘贴的 attach」。
 * 只读 Gateway 内存里的实例表（不探测），所以 list 不需要额外往返。
 */
function attachView(engineAddon: unknown): Record<string, unknown> {
  const instances = gatewayInstances(engineAddon) || []
  const ready = instances.filter((x) => x.ready)
  return {
    connected: ready.length > 0,
    ready_instances: ready.length,
    instanceId: ready.length === 1 ? ready[0].instanceId : null,
    next_actions: ready
      .slice(0, 3)
      .map((x) => 'blender_session action=attach instance_id=' + String(x.instanceId)),
  }
}

/**
 * GET /status：常规状态 + 可选本地证据（工单 6）；evidenceOnly=1 是 list 的轻量取证据面。
 * `origin` 是请求的 Origin 头：面板的「运行诊断」跨源读这条路由，带上它响应才有 CORS 允许名单。
 */
async function statusRoute(
  E: HealthRouteDeps,
  res: ServerResponse,
  url: URL,
  load: EvidenceCollector,
  origin?: string,
): Promise<void> {
  const { PORT, engine, engineProvenance, json, stats } = E
  if (truthy(url.searchParams.get('evidenceOnly'))) {
    const attach = attachView(E.addon ?? engine.addon)
    const evidence = await evidenceFor(url, PORT, load, {
      workerPids: workerPidsOf(engine),
      addonConnected: attach.connected === true,
    })
    if (evidence) evidence.sessions = sessionBriefs(E)
    json(
      res,
      200,
      {
        ok: true,
        local_evidence: evidence,
        addon: attach,
        next_actions: attach.next_actions,
      },
      origin,
    )
    return
  }
  try {
    // 4a：宿主层快照在边界取一次，status 的两个 provenance 入口吃同一份（不再各自发现 env）。
    const layers = { host: hostLayerAtEdge() }
    const s = objArg(await engine.status({ layers }))
    const m = objArg(engine.metrics())
    const payload = statusPayload(E, provenanceOf(engineProvenance, { layers }), s, m)
    // 工单 6：list 要能看见 local_processes / ports / ports_evidence —— 显式 evidence=1 才扫。
    const attach = attachView(E.addon ?? engine.addon)
    const evidence = await evidenceFor(url, PORT, load, {
      workerPids: workerPidsOf(engine),
      addonConnected: attach.connected === true,
    })
    if (evidence) payload.local_evidence = evidence
    json(res, 200, payload, origin)
  } catch (e) {
    const m2 = objArg(engine.metrics())
    json(
      res,
      200,
      {
        ok: false,
        error: errorMessage(e),
        stats: stats,
        metrics: m2,
        diagnosis: errorField(e, 'diagnosis') || m2.lastDiagnosis || null,
      },
      origin,
    )
  }
}

/**
 * S-1：doctor 的 virtualGui 判定必须和 start 用**同一个**判据 ——
 * `registry.findForCaller(caller)`（不是 listFor，它会把别人的会话也列进来）
 * 命中一扇就绪的 user-gui 时，归属直接问 display-gate 导出的 userGuiClaim。
 * 只读：注册表坏了就按「没有窗口」算，/doctor 不许因此 500。
 */
function callerUserGuiClaim(E: HealthRouteDeps, caller: CallerIdentity): UserGuiClaim | null {
  try {
    const session = E.sessionRegistry.findForCaller(caller)
    if (!session || session.kind !== 'user-gui' || session.status !== 'ready') return null
    return userGuiClaim(session, caller)
  } catch {
    return null
  }
}

/**
 * GET /doctor：forced no-addon / fixture 回放 + 同源证据（6b/c）。
 * `origin` 同 statusRoute：面板跨源读，带上才有 CORS 允许名单。
 */
async function doctorRoute(
  E: HealthRouteDeps,
  res: ServerResponse,
  url: URL,
  load: EvidenceCollector,
  origin?: string,
): Promise<void> {
  const { PORT, describeConfig, engine, json, stats } = E
  try {
    const opts = doctorOptions(url)
    const attach = attachView(E.addon ?? engine.addon)
    // The addon probe waits on a socket (up to its own budget); run the local
    // process/port scan while that wait is in flight instead of after it, so a
    // half-open addon does not pay both budgets back to back (doctor-bounded).
    const evidencePromise = new Promise<Record<string, unknown>>((resolve) => {
      setImmediate(() => {
        void load({
          gatewayPort: PORT,
          probeFixture: typeof opts.probeFixture === 'string' ? opts.probeFixture : null,
          workerPids: workerPidsOf(engine),
          addonConnected: attach.connected === true,
        }).then(
          (value) => resolve(value as unknown as Record<string, unknown>),
          // 扫描自己抛错也要如实降级（degraded 永远不是 pass），不能让 /doctor 500。
          (e) => resolve({ ok: false, degraded: true, error: errorMessage(e) }),
        )
      })
    })
    // S-1：把 caller（以及它与 start 同源的归属结论）递进 engine —— doctor 的
    // virtualGui.available_for_caller 就是在这一次调用里算出来的；没有身份就如实 null。
    const caller = currentCaller()
    const claim = caller ? callerUserGuiClaim(E, caller) : null
    // 4a：doctor 内部的 statusView → engineProvenance 也吃这份显式快照。
    const d = objArg(
      await engine.doctor({
        ...opts,
        caller: caller
          ? {
              hostId: caller.hostId,
              dshSessionId: caller.dshSessionId,
              agentId: caller.agentId,
              role: caller.role,
            }
          : null,
        claim,
        layers: { host: hostLayerAtEdge() },
      }),
    )
    // 工单 6：no-addon 态也必须给端口证据 —— 证据在路由层合并，engine 不必知道扫描。
    d.local_evidence = await evidencePromise
    const evidence = objArg(d.local_evidence)
    evidence.sessions = sessionBriefs(E)
    // verdict 判的是"现场证据是否完整可信"（ok 判 addon 通道，两件事分开）。
    d.verdict = evidence.ok === true && evidence.degraded !== true ? 'ok' : 'degraded'
    if (evidence.degraded === true) d.evidence_error = evidence.error || 'scan degraded'
    // 0 会话/无 addon 时也要给**可粘贴**的 attach（3.1+ addon 主动拨入，不需要点 Connect）。
    if (!Array.isArray(d.next_actions) || d.next_actions.length === 0) {
      d.next_actions = attach.next_actions
    }
    json(
      res,
      200,
      {
        ok: true,
        ...d,
        config: describeConfig({ port: PORT }),
        metrics: engine.metrics(),
        stats: stats,
      },
      origin,
    )
  } catch (e) {
    json(res, 200, { ok: false, error: errorMessage(e), metrics: engine.metrics() }, origin)
  }
}

// HTTP 路由 /health：健康/状态/医生 + 已移除面板 410
/**
 * 三条浏览器可读的路由（/health /status /doctor）都把请求的 Origin 交给 json()：
 * 面板跨源读它们，没有 CORS 允许名单浏览器直接 `Failed to fetch`（2026-12-05 现场）。
 * 没有 Origin 的调用（看护、宿主、curl）响应头不变。
 */
export function createHealthRoutes(E: HealthRouteDeps, options: EvidenceLoaderOptions = {}) {
  const { engineProvenance, json, leaseView, reqCounts, rttView, stats } = E
  // 缓存 / in-flight 是**实例内**状态：不同 Gateway、不同单测互不串扰。
  const { load } = createEvidenceLoader(options)
  /** 请求的 Origin（没有请求对象也安全：处理器在单测里会被以裸对象直接调用）。 */
  const originOf = (req: IncomingMessage | undefined): string | undefined =>
    req && req.headers ? req.headers.origin : undefined
  return {
    async health(req: IncomingMessage, res: ServerResponse, _url: URL, _p: string): Promise<void> {
      json(
        res,
        200,
        {
          ok: true,
          stats: stats,
          lease: leaseView(),
          requests: Object.fromEntries(reqCounts),
          // v0.9.4：分布 + 后端自身内存。⚠ 不含 blender.exe 的 RSS ——
          // 它在 Windows 侧，取一次要起 tasklist（~百 ms 级），不该塞进健康探针的热路径。
          rtt: rttView(),
          // v0.9.6：加载版本自证（内容哈希，不是 mtime）——"要不要重启后端"在这里一眼可见。
          // 只做本地读+哈希（~0.5 ms），不 spawn 干净进程；强对拍走 /plan op=catalog args={verify:true}。
          provenance: provenanceOf(engineProvenance, { layers: { host: hostLayerAtEdge() } }),
          gateway:
            typeof E.gatewayOwner === 'function' ? (E.gatewayOwner as () => unknown)() : null,
          backend: {
            pid: process.pid,
            rssMB: Math.round(process.memoryUsage().rss / 1048576),
            uptimeMs: Date.now() - stats.startedAt,
          },
        },
        originOf(req),
      )
      return
    },
    async gone(req: IncomingMessage, res: ServerResponse, _url: URL, _p: string): Promise<void> {
      json(res, 410, {
        ok: false,
        error: 'gone',
        reason: '人肉视口面板（网页 UI + MJPEG 直播 + 输入注入）已移除',
        hint: '请关闭此标签页；Blender 交互改用 AI 通道：blender_see / blender_py / blender_see',
        removedAt: '2026-09-12',
      })
      return
    },
    status(req: IncomingMessage, res: ServerResponse, url: URL, _p: string): Promise<void> {
      return statusRoute(E, res, url, load, originOf(req))
    },
    doctor(req: IncomingMessage, res: ServerResponse, url: URL, _p: string): Promise<void> {
      return doctorRoute(E, res, url, load, originOf(req))
    },
  }
}
