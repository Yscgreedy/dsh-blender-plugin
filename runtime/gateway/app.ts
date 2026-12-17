// Gateway HTTP app assembly: one loopback server, the existing 29 routes, and
// the /addon WebSocket upgrade. No addon listener, no second port.
import http from 'node:http'
import type { Server } from 'node:http'
import { createEngine, engineProvenance } from '../engine.js'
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
import { createTraceRecorder, sanitizeSessionId } from '../http/trace.js'
import { createSessionTreeTracker } from '../http/trace-tree.js'
import { createTraceDirectoryWriter } from '../http/trace-writer.js'
import { createSessionEventDispatch } from '../http/trace-session-events.js'
import { buildAddonEvent, buildJobTransitionEvent, shouldKeepRecord } from '../http/trace-v2.js'
import { isRecord } from '../foundation/json.js'
import {
  readTraceConfig,
  resolveTracePolicy,
  toLegacyTraceMode,
  tracePanelPayload,
  updateTraceConfig,
} from '../core/sessions/trace-policy.js'
import type {
  TraceConfigFile,
  TraceResolveContext,
  TraceScope,
} from '../core/sessions/trace-policy.js'
import type { TraceDispatchTarget, TraceRecorder, TraceSink } from '../http/trace.js'
import type { SessionTreeTracker } from '../http/trace-tree.js'
import { traceStorage } from '../http/routes/session/app-trace.js'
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
function createTraceRuntime(opts: GatewayAppOptions, port: number) {
  const storage = traceStorage(port)
  const cfgRef = { current: readTraceConfig(storage.file, storage.fallbackDir) }
  const treeTracker = createSessionTreeTracker()
  const dirWriter = createTraceDirectoryWriter()
  const slot = { current: opts.trace !== undefined ? opts.trace : null }

  function emitSessionEvent(
    rawSessionId: string,
    makeEntry: (rootSessionId: string, workspace: string | null) => Record<string, unknown>,
  ): void {
    const rootSessionId = treeTracker.rootSessionFor(rawSessionId)
    const workspace = treeTracker.workspaceForSession(rawSessionId)
    const policy = resolveTracePolicy(cfgRef.current, { rootSessionId, workspace })
    if (policy.level === 'off') return
    const entry = makeEntry(rootSessionId, workspace)
    if (!shouldKeepRecord(entry, policy.errorsOnly)) return
    const sessionDir = policy.sessionDir || `${policy.dir}/${sanitizeSessionId(rootSessionId)}`
    void dirWriter.writeRecord({ sessionDir, fileName: 'events.jsonl' }, entry)
  }

  return { cfgRef, treeTracker, dirWriter, slot, emitSessionEvent, storage }
}

function installTrace(
  opts: GatewayAppOptions,
  E: HttpRouteDeps,
  rt: ReturnType<typeof createTraceRuntime>,
): TraceSink {
  const { cfgRef, treeTracker, dirWriter, slot } = rt
  // #88: 会话第一次出现在 Gateway 时就把目录、meta.json 与 events.jsonl 立起来，
  // 而不是等第一条 job_transition / addon 事件 —— 没有后台作业的会话也要有完整布局。
  const sessionEvents = createSessionEventDispatch({
    write: (target, entry) => dirWriter.writeRecord(target, entry),
  })
  E.traceControl = makeTraceControl(slot, cfgRef, CFG.workDirWsl, treeTracker, rt.storage)
  if (opts.trace !== undefined) {
    return {
      get mode() {
        return slot.current ? slot.current.mode : 'off'
      },
      record: (entry) => (slot.current ? slot.current.record(entry) : Promise.resolve()),
      flush: () => (slot.current ? slot.current.flush() : Promise.resolve()),
    }
  }
  return {
    get mode() {
      return toLegacyTraceMode(cfgRef.current.global.level)
    },
    resolveFor(caller, registry): TraceDispatchTarget | null {
      const res = treeTracker.resolve(caller, registry)
      const policy = resolveTracePolicy(cfgRef.current, {
        rootSessionId: res.rootSessionId,
        workspace: res.workspace,
      })
      if (policy.level === 'off') return null
      const target = { ...res, policy }
      sessionEvents.note(target)
      return target
    },
    recordTo(target, entry, blobs): Promise<void> {
      const sessionDir =
        target.policy.sessionDir ||
        `${target.policy.dir}/${sanitizeSessionId(target.rootSessionId)}`
      return dirWriter.writeRecord(
        {
          sessionDir,
          fileName: target.fileName,
          meta: {
            rootSessionId: target.rootSessionId,
            workspace: target.workspace,
            agents: target.agents,
            level: target.policy.level,
          },
          blobs,
        },
        entry,
      )
    },
    record: () => Promise.resolve(),
    flush: () => dirWriter.flush(),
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

function emitInstanceAddonEvent(
  registry: SessionRegistry | null,
  rt: ReturnType<typeof createTraceRuntime>,
  instanceId: string,
  eventName: string,
  detail: Record<string, unknown>,
): void {
  if (!registry) return
  for (const s of registry.list()) {
    const sInst = typeof s.instanceId === 'string' ? s.instanceId : ''
    if (instanceId && sInst && sInst !== instanceId) continue
    const owner = isRecord(s.owner) ? s.owner : null
    const rawSess = owner && typeof owner.dshSessionId === 'string' ? owner.dshSessionId : ''
    if (!rawSess) continue
    rt.emitSessionEvent(rawSess, (rootSessionId, workspace) =>
      buildAddonEvent({
        rootSessionId,
        workspace,
        instanceId: sInst || instanceId,
        eventName,
        detail,
      }),
    )
  }
}

/** Forward addon events to the session registry and any external listener. */
function addonEventSink(
  opts: GatewayAppOptions,
  registryRef: { current: SessionRegistry | null },
  rt: ReturnType<typeof createTraceRuntime>,
): (event: Record<string, unknown>) => void {
  return (event) => {
    const inst =
      event.instanceId === null || event.instanceId === undefined ? '' : String(event.instanceId)
    if (event.type === 'event' && event.name === 'pause' && registryRef.current) {
      registryRef.current.applyHumanPause(inst || undefined, event.paused === true)
      emitInstanceAddonEvent(registryRef.current, rt, inst, 'pause', {
        paused: event.paused === true,
      })
    }
    if (event.type === 'connection_closed' && registryRef.current) {
      emitInstanceAddonEvent(registryRef.current, rt, inst, 'connection_closed', {})
      registryRef.current.handleInstanceGone(inst)
    }
    if (event.type === 'event' && event.name === 'human_edit' && registryRef.current) {
      const edits = [
        ...(Array.isArray(event.objects) ? event.objects : []),
        ...(Array.isArray(event.collections) ? event.collections : []),
        ...(Array.isArray(event.datablocks) ? event.datablocks : []),
        ...(Array.isArray(event.views)
          ? event.views.map((view: unknown) => ({
              ...(view as Record<string, unknown>),
              observed: true,
            }))
          : []),
      ] as Record<string, unknown>[]
      registryRef.current.applyHumanEdits(inst || undefined, edits)
      emitInstanceAddonEvent(registryRef.current, rt, inst, 'human_edit', { count: edits.length })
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

function makeTraceControl(
  slot: { current: TraceRecorder | null },
  cfgRef: { current: TraceConfigFile },
  workDir: string,
  treeTracker: SessionTreeTracker,
  { file: configFile, fallbackDir }: ReturnType<typeof traceStorage>,
) {
  const enrichCtx = (ctx: TraceResolveContext = {}): TraceResolveContext => {
    const rawSess = ctx.rootSessionId ? String(ctx.rootSessionId).trim() : ''
    const rootSessionId = rawSess ? treeTracker.rootSessionFor(rawSess) : null
    const workspace =
      ctx.workspace || (rawSess ? treeTracker.workspaceForSession(rawSess) : null) || null
    return { rootSessionId, workspace }
  }
  return {
    view: (ctx: TraceResolveContext = {}) =>
      tracePanelPayload(cfgRef.current, enrichCtx(ctx), true, configFile),
    set: (payload: Record<string, unknown>): Record<string, unknown> => {
      const written = updateTraceConfig(
        {
          scope: payload.scope as TraceScope,
          target: typeof payload.target === 'string' ? payload.target : null,
          level: payload.level,
          dir: typeof payload.dir === 'string' || payload.dir === null ? payload.dir : undefined,
          errorsOnly:
            typeof payload.errorsOnly === 'boolean' || payload.errorsOnly === null
              ? payload.errorsOnly
              : undefined,
        },
        { file: configFile, fallbackDir },
      )
      if (!written.ok || !written.config) return { ...written, trace: null }
      cfgRef.current = written.config
      const next = toLegacyTraceMode(written.config.global.level)
      if (slot.current) {
        if (next === 'off') slot.current = null
        else slot.current.setMode(next)
      } else if (next !== 'off') {
        slot.current = createTraceRecorder({ mode: next, workDir })
      }
      const ctx = enrichCtx({
        rootSessionId:
          typeof payload.dshSessionId === 'string'
            ? payload.dshSessionId
            : payload.scope === 'session' && typeof payload.target === 'string'
              ? payload.target
              : null,
        workspace:
          typeof payload.workspace === 'string'
            ? payload.workspace
            : payload.scope === 'workspace' && typeof payload.target === 'string'
              ? payload.target
              : null,
      })
      return {
        ok: true,
        mode: next,
        effective: 'immediate',
        file: written.file,
        backup: written.backup,
        trace: tracePanelPayload(written.config, ctx, true, configFile),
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

function jobTransitionSink(rt: ReturnType<typeof createTraceRuntime>) {
  return ({
    job,
    from,
    to,
    reason,
    at,
  }: {
    job: { id: string; kind: string; owner?: { dshSessionId?: string } | null }
    from: string | null
    to: string
    reason: string
    at: number
  }) => {
    if (!job.owner?.dshSessionId) return
    rt.emitSessionEvent(job.owner.dshSessionId, (rootSessionId, workspace) =>
      buildJobTransitionEvent({
        rootSessionId,
        workspace,
        jobId: job.id,
        kind: job.kind,
        from,
        to,
        reason,
        at,
      }),
    )
  }
}

/** Build the Gateway app without listening; tests and the process entry share it. */
export function createGatewayApp(opts: GatewayAppOptions = {}): GatewayApp {
  const port = opts.port ?? GATEWAY_DEFAULT_PORT
  const host = opts.host ?? HOST
  const registryRef: { current: SessionRegistry | null } = { current: null }
  const jobQueueRef: { current: JobQueue | null } = { current: null }
  const traceRt = createTraceRuntime(opts, port)
  const addonGateway = new AddonGateway({
    ...opts,
    onEvent: addonEventSink(opts, registryRef, traceRt),
  })
  const addonClient = new GatewayAddonClient(addonGateway)
  installPresencePublisher(addonClient)
  const engine = createEngine({ addonClient: addonClient as unknown as AddonClient })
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
    onTransition: jobTransitionSink(traceRt),
  })
  jobQueueRef.current = jobQueue
  const E: HttpRouteDeps = {
    sessionRegistry,
    jobQueue,
    addon: addonClient,
    gatewayOwner: () => app.owner,
    engine,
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
  const trace = installTrace(opts, E, traceRt)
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
