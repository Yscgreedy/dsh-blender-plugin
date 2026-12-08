// Gateway HTTP app assembly: one loopback server, the existing 29 routes, and
// the /addon WebSocket upgrade. No addon listener, no second port.
import http from 'node:http'
import type { Server } from 'node:http'
import { createEngine, engineProvenance } from '../engine.js'
import { createSelectionStore } from '../selectionstore.js'
import { CFG, describeConfig } from '../config.js'
import { HOST, stats, pushRtt, rttView, reqCounts, bump } from '../http/config.js'
import { json, streamJson, readBody, hostJson, hostErrText } from '../http/response.js'
import { LEASE, leaseView, releaseStaleLease, leaseAcquire } from '../http/lease.js'
import { writeGate } from '../http/write-gate.js'
import { SessionRegistry } from '../core/sessions/registry.js'
import { JobQueue } from '../core/queue/manager.js'
import { SpawnJobExecutor } from '../core/queue/spawn-executor.js'
import { installPresencePublisher } from './presence-push.js'
import { gatewayInstances } from '../transport/addon-handshake.js'
import { createRouter } from '../http/router.js'
import { createTraceRecorder } from '../http/trace.js'
import { setTraceMode, tracePanelPayload, traceSettingView } from '../core/sessions/trace-policy.js'
import type { TraceRecorder, TraceSink } from '../http/trace.js'
import { createRoutes, CONTRACT_ROUTES } from '../http/routes/index.js'
import { AddonGateway, GatewayAddonClient, GATEWAY_DEFAULT_PORT } from '../transport/addon-ws.js'
import type { EngineSurface } from '../core/engine/types.js'
import type { AddonClient } from '../transport/probes.js'
import type { HttpRouteDeps } from '../http/routes/deps.js'
import type { AddonGatewayOptions } from '../transport/addon-ws.js'
import type { GatewayOwner } from './owner.js'

export interface GatewayAppOptions extends AddonGatewayOptions {
  port?: number
  host?: string
  /**
   * 只由进程入口（runtime/gateway.ts）打开：打开后 action=reload / action=shutdown
   * 才会真的排定 process.exit —— 测试里进程不能自己死。
   */
  selfExit?: boolean
  /** Opt-in Trace 写入器覆盖（单测用；默认按 CFG.trace 构造）。 */
  trace?: TraceRecorder | null
}

/**
 * 装上 trace：装配 recorder、把「可换的引用」交给路由器、把控制器交给 /lease。
 *
 * 为什么是「槽位 + sink」而不是一个常量 recorder：面板可以在 off ↔ 1/verbose 之间切，
 * 而 createTraceRecorder 对 off 返回 null —— 对象本身存在与否都会变。路由器只认
 * TraceSink（mode 现读、record/flush 转发），所以换 recorder 不需要重建 server。
 */
function installTrace(opts: GatewayAppOptions, E: HttpRouteDeps): TraceSink {
  const slot = { current: resolveTrace(opts) }
  E.traceControl = makeTraceControl(slot, CFG.workDirWsl)
  return {
    // 每次调用现读槽位：面板一改，下一次请求就按新模式记录，不必重启。
    get mode() {
      return slot.current ? slot.current.mode : 'off'
    },
    record: (entry) => (slot.current ? slot.current.record(entry) : Promise.resolve()),
    flush: () => (slot.current ? slot.current.flush() : Promise.resolve()),
  }
}

export interface GatewayApp {
  server: Server
  engine: EngineSurface
  sessionRegistry: SessionRegistry
  jobQueue: JobQueue
  addonGateway: AddonGateway
  addonClient: GatewayAddonClient
  port: number
  host: string
  routes: string[]
  owner: GatewayOwner | null
  /** 面板可换的 trace 出口（off 时 mode='off'、不落盘）。 */
  trace: TraceSink
  close: () => void
}

/** Forward addon events to the session registry and any external listener. */
function addonEventSink(
  opts: GatewayAppOptions,
  registryRef: { current: SessionRegistry | null },
): (event: Record<string, unknown>) => void {
  return (event) => {
    if (event.type === 'event' && event.name === 'pause' && registryRef.current) {
      registryRef.current.applyHumanPause(
        event.instanceId === null ? undefined : String(event.instanceId),
        event.paused === true,
      )
    }
    if (event.type === 'connection_closed' && registryRef.current) {
      registryRef.current.handleInstanceGone(String(event.instanceId || ''))
    }
    if (event.type === 'event' && event.name === 'human_edit' && registryRef.current) {
      // objects/collections 是 addon 判成"数据改动"的记录，views 是它判成"观察态"的
      // 事实；三者都进同一个决策函数，addon 标错时 Gateway 能把 view 提升回数据改动
      // （#27：证据可由 host 复核）。没有 signals 的老 addon 仍按原来的数据改动处理。
      registryRef.current.applyHumanEdits(
        event.instanceId === null ? undefined : String(event.instanceId),
        [
          ...(Array.isArray(event.objects) ? event.objects : []),
          ...(Array.isArray(event.collections) ? event.collections : []),
          ...(Array.isArray(event.datablocks) ? event.datablocks : []),
          ...(Array.isArray(event.views)
            ? event.views.map((view: unknown) => ({
                ...(view as Record<string, unknown>),
                observed: true,
              }))
            : []),
        ] as Record<string, unknown>[],
      )
    }
    opts.onEvent?.(event)
  }
}

/**
 * The live liveness probe attachChecked uses (S-1): the transport-level ping is
 * the only proof that the addon inside that Blender still runs its command loop.
 * Extracted so createGatewayApp stays an assembly sequence, not a closure gallery.
 */
function addonPingProbe(addonClient: GatewayAddonClient): (instanceId: string) => Promise<boolean> {
  return async (instanceId: string): Promise<boolean> => {
    try {
      const reply = await addonClient.send('ping', {}, 3000, { instanceId })
      const rec = reply && typeof reply === 'object' ? (reply as Record<string, unknown>) : {}
      return rec.ok !== false
    } catch (error) {
      return false
    }
  }
}

/**
 * How many headless/render jobs the queue is running right now (S-5c).
 *
 * Read through the queue's own perf projection instead of poking at job records:
 * `byState.running` is the figure the queue already publishes on /host/jobs, and a
 * queue that cannot answer (null, a shape change) reads as 0 — which is exactly
 * the pre-S-5c budget behaviour rather than a blocked start.
 */
function runningJobCount(queue: JobQueue | null): number {
  if (!queue) return 0
  const byState = queue.perf().byState as Record<string, unknown> | undefined
  const running = Number(byState ? byState.running : 0)
  return Number.isFinite(running) && running > 0 ? Math.floor(running) : 0
}

function resolveTrace(opts: GatewayAppOptions): TraceRecorder | null {
  return opts.trace !== undefined
    ? opts.trace
    : createTraceRecorder({ mode: CFG.trace.mode, workDir: CFG.workDirWsl })
}

/**
 * 面板的 trace 开关：把「面板点了」直接落到**活着的** recorder 上。
 *
 * 两种切换形态：
 *   · off ↔ 1/verbose：recorder 的**存在与否**变了（createTraceRecorder 对 off 返回 null），
 *     只能换整个对象 —— 所以这里持有一个可变槽，路由器每次调用时读它；
 *   · 1 ↔ verbose：同一个 recorder 改 mode 即可（请求/响应体的采集口径跟着变）。
 * 写盘与注释都在 setTraceMode 里（只碰配置文件 trace 一个键，写前留 .bak）。
 */
function makeTraceControl(slot: { current: TraceRecorder | null }, workDir: string) {
  return {
    view: () => tracePanelPayload(traceSettingView(slot.current ? slot.current.mode : 'off'), true),
    set: (mode: unknown): Record<string, unknown> => {
      const written = setTraceMode(mode)
      if (!written.ok) return { ...written, trace: null }
      const next = written.mode || 'off'
      if (next === 'off') {
        slot.current = null
      } else if (slot.current) {
        slot.current.setMode(next)
      } else {
        slot.current = createTraceRecorder({ mode: next, workDir })
      }
      return {
        ok: true,
        mode: next,
        effective: 'immediate',
        file: written.file,
        backup: written.backup,
        previous: written.previous,
        created: written.created,
        trace: tracePanelPayload(traceSettingView(next), true),
      }
    },
  }
}

/**
 * Best-effort shutdown steps: one failing subsystem must not keep the others alive.
 * `jobQueue.flush()` is in the list because the queue persists off the hot path (#74).
 */
function closeQuietly(steps: Array<() => void>): void {
  for (const step of steps) {
    try {
      step()
    } catch (e) {
      /* ignore */
    }
  }
}

/** Build the Gateway app without listening; tests and the process entry share it. */
export function createGatewayApp(opts: GatewayAppOptions = {}): GatewayApp {
  const port = opts.port ?? GATEWAY_DEFAULT_PORT
  const host = opts.host ?? HOST
  const registryRef: { current: SessionRegistry | null } = { current: null }
  // S-5c: the registry is assembled before the queue (the queue's reservedGpu reads
  // the registry), so the virtual-gui budget reaches the queue through this ref.
  // Until it is filled, jobLoad reads 0 = the old budget.
  const jobQueueRef: { current: JobQueue | null } = { current: null }
  const addonGateway = new AddonGateway({ ...opts, onEvent: addonEventSink(opts, registryRef) })
  const addonClient = new GatewayAddonClient(addonGateway)
  installPresencePublisher(addonClient)
  const engine = createEngine({ addonClient: addonClient as unknown as AddonClient })
  const selectionStore = createSelectionStore()
  const sessionRegistry = new SessionRegistry(
    () =>
      (gatewayInstances(addonClient) || []).map((x) => ({
        instanceId: x.instanceId,
        kind: x.kind,
        ready: x.ready,
        project: x.project,
      })),
    {
      // attachChecked: a live ping, not the listed socket.
      verify: addonPingProbe(addonClient),
      // S-5c: virtual-gui admission and the post-ready recheck reserve memory for
      // the running headless/render jobs, so a start does not eat their budget.
      jobLoad: () => runningJobCount(jobQueueRef.current),
    },
  )
  registryRef.current = sessionRegistry
  // 队列容量来自 runtime/config.ts 的三段式（Q-1）：env → features.queue → 默认 1/2/64/8，
  // 不在这里写死、也不做自适应；写错的值已在那里回落到默认并留下 invalid:… 来源。
  const queueCapacity = CFG.features.queue
  const jobQueue = new JobQueue({
    executor: new SpawnJobExecutor(),
    capacity: {
      gpu: queueCapacity.gpu,
      cpu: queueCapacity.cpu,
      pending: queueCapacity.pending,
      ownerQuota: queueCapacity.ownerQuota,
    },
    // 每个 starting/ready 的 virtual-gui 占 1 个 GPU slot（Q-2）：render 在它活着时排队并
    // 得到 decision.reason='virtual_gui'，而不是挤上去把显存打爆。
    reservedGpu: () => sessionRegistry.virtualGuiCount(),
    // 读面单源：队列 miss 时问磁盘台账（execution/jobs 的 ledger 恢复），
    // 于是"重启后按 id 查状态"只有 /job 的队列面一条路径。
    ledgerStatus: (id) => {
      const snap = engine.job.status(id) as Record<string, unknown>
      return snap && snap.status !== 'unknown' ? snap : null
    },
  })
  jobQueueRef.current = jobQueue
  const E: HttpRouteDeps = {
    sessionRegistry,
    jobQueue,
    addon: addonClient,
    gatewayOwner: () => app.owner,
    engine,
    selectionStore,
    PORT: port,
    HOST: host,
    stats,
    json,
    streamJson,
    readBody,
    pushRtt,
    rttView,
    reqCounts,
    LEASE,
    leaseView,
    releaseStaleLease,
    leaseAcquire,
    // The write gate gets the registry explicitly; routes keep the single-arg
    // LeaseGateFn signature, so no route reads the registry behind the gate's back.
    writeGate: (path, p) => writeGate(path, p, sessionRegistry),
    describeConfig,
    engineProvenance,
    hostJson,
    hostErrText,
    // H2/H4 控制面：关停/自重启的出口。close 引用 app（后定义，调用时才求值）。
    gatewayControl: {
      selfExit: opts.selfExit === true,
      close: () => app.close(),
      pid: process.pid,
    },
  }
  const trace = installTrace(opts, E)
  const routes = createRoutes(E)
  const server = http.createServer(
    createRouter({ HOST: host, PORT: port, bump, routes, sessionRegistry, trace }),
  )
  addonGateway.attach(server)
  const app: GatewayApp = {
    server,
    engine,
    sessionRegistry,
    jobQueue,
    addonGateway,
    addonClient,
    port,
    host,
    routes: CONTRACT_ROUTES,
    owner: null,
    trace,
    close: () => {
      // #74: the queue persists off the hot path, so shutdown must land the latest
      // snapshot instead of dropping a still-debounced write.
      closeQuietly([
        () => engine.stop(),
        () => addonGateway.close(),
        () => jobQueue.flush(),
        () => server.close(),
      ])
    },
  }
  return app
}
