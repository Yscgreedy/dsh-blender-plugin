// virtual-gui lifecycle.
//
// A start is only successful once the addon handshake for the exact instance the Gateway spawned is
// visible. Every failure path stops the provider again, so an aborted start never leaves a Blender
// process or a half-registered session.
import { randomUUID } from 'node:crypto'
import { addTraceWaitMs } from '../../http/trace.js'
import { availabilityFailure } from '../availability.js'
import type { AvailabilityFailure } from '../availability.js'
import { startVirtualGuiGate } from './display-gate.js'
import type { VirtualGuiGateSuccess } from './display-gate.js'
import { fail, ownerMatches, ownerOf, sessionView } from './types.js'
import type {
  CallerIdentity,
  InstanceRef,
  SessionCleanup,
  SessionRecord,
  SessionResult,
} from './types.js'
import { admitVirtualGui, VIRTUAL_GUI_JOB_MEMORY_ESTIMATE_BYTES } from '../../display/limits.js'
import type { VirtualGuiAdmission, VirtualGuiLimits } from '../../display/limits.js'
import type { DisplayCapabilities, DisplayInstance, DisplayProvider } from '../../display/types.js'
import { awaitVirtualGuiHandshake } from './virtual-gui-handshake.js'
import {
  handshakeDiagnostics,
  providerFailure,
  verifyCleanup,
} from './virtual-gui-diagnostics.js'
import { poolQuota, poolQuotaFailure } from './pool-quota.js'
import { CFG } from '../../config.js'

/**
 * 握手超时的兜底常量（60 s）。可配置口径是配置文件 `features.virtualGuiHandshakeMs`
 * （5–300 s，见 runtime/config.ts），不再是环境变量：那个环境变量只能从启动环境设置，
 * 而用户最自然的写法 —— `.env` —— 恰恰会让 DSH 宿主启动期直接抛错。
 */
export const VIRTUAL_GUI_HANDSHAKE_TIMEOUT_MS = 60_000

export function resolveVirtualGuiHandshakeTimeoutMs(): number {
  const configured = Number(CFG.features.virtualGuiHandshakeMs)
  if (!Number.isFinite(configured) || configured <= 0) return VIRTUAL_GUI_HANDSHAKE_TIMEOUT_MS
  return Math.max(5_000, Math.min(300_000, configured))
}
/**
 * Ownership window for a subagent that starts its own virtual-gui.
 *
 * attach.ts keeps "a subagent never becomes the owner" for a GUI that already exists, but the
 * starter of this window has to own it: it holds no grant on the session it just created and
 * claimFreeSession refuses subagents, so without ownership it could not write into the Blender it
 * spawned. The generic 30 s subagent TTL is shorter than the 120 s client wait, so any same-host
 * attach during that wait saw a stale owner, pruned it, and claimed the session. Five minutes
 * covers the longest synchronous tool call; afterwards the record expires and is reclaimable.
 */
export const VIRTUAL_GUI_SUBAGENT_OWNER_STALE_MS = 300_000
/**
 * How long after "ready" the budget is priced again (S-5b).
 *
 * Long enough for the spawned Blender to have loaded its startup scene (that is
 * where the memory actually goes), short enough to be inside the same tool call
 * the caller is still waiting on. The timer is unref'd and cancelled on
 * stop/release, so it never holds the Gateway open for accounting.
 */
export const VIRTUAL_GUI_BUDGET_RECHECK_MS = 5_000
const HANDSHAKE_POLL_MS = 100

/** Everything the lifecycle needs from the registry it belongs to. */
export interface VirtualGuiHost {
  display(): DisplayCapabilities
  findForCaller(c: CallerIdentity): SessionRecord | null
  getSession(sessionId: string): SessionRecord | null
  virtualGuiCount(): number
  limits(): VirtualGuiLimits
  addSession(session: SessionRecord): void
  removeSession(sessionId: string): void
  releaseSession(session: SessionRecord): void
  waitForInstance(instanceId: string, timeoutMs: number): Promise<boolean>
  /**
   * How many headless/render jobs the queue is running right now (S-5c).
   *
   * Optional: a host that cannot answer (tests, embedders) leaves the memory
   * budget exactly as it was before S-5c.
   */
  jobLoad?: () => number
}

export type ProviderSelector = (capabilities: DisplayCapabilities) => DisplayProvider | null

export interface VirtualGuiStartOptions {
  kind?: string
  consentToken?: string
  /** Manual consent: how long this start waits for the human's decision. */
  waitMs?: number
}

function gib(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1) + ' GiB'
}

/**
 * Memory the running job load reserves right now (S-5c).
 *
 * The queue owns its own Blender processes; free memory does not say how many are
 * alive. Each running job is counted at VIRTUAL_GUI_JOB_MEMORY_ESTIMATE_BYTES so a
 * virtual-gui start does not price itself against memory those jobs hold. A host
 * without jobLoad, a throwing probe, or a non-positive answer all mean "0": the
 * budget then behaves exactly as it did before S-5c.
 */
function jobReservationBytes(host: VirtualGuiHost): number {
  const probe = host.jobLoad
  if (!probe) return 0
  // Assigned only on the success path: a throwing probe returns 0 before the
  // value is ever read, so there is no meaningful initial value to declare.
  let running: number
  try {
    running = Number(probe())
  } catch {
    return 0
  }
  if (!Number.isFinite(running) || running <= 0) return 0
  return Math.floor(running) * VIRTUAL_GUI_JOB_MEMORY_ESTIMATE_BYTES
}

/**
 * Refuse an admission.
 *
 * Two refusals keep the caller-visible `stage=session` / `code=capacity` pair and differ only in
 * the reason and the numbers behind it: evidence.reason is the admission verdict (`limit` /
 * `memory`), the limit resolver's own verdict stays under `limit_reason`, and `low_resource`
 * keeps its meaning.
 */
function capacityFailure(
  admission: VirtualGuiAdmission,
  limits: VirtualGuiLimits,
): AvailabilityFailure {
  const overMemory = admission.reason === 'memory'
  const shortBy = Math.max(0, admission.required_bytes - admission.free)
  return availabilityFailure({
    stage: 'session',
    code: 'capacity',
    rootCause: overMemory
      ? 'not enough free memory for another virtual-gui: ' +
        gib(admission.required_bytes) +
        ' needed (' +
        gib(admission.per_instance_bytes) +
        ' per instance + ' +
        gib(admission.reserve_host_bytes) +
        ' host reserve), ' +
        gib(admission.free) +
        ' free' +
        (admission.job_mem_bytes > 0
          ? ' minus ' +
            gib(admission.job_mem_bytes) +
            ' reserved for running jobs (' +
            gib(admission.effective_free) +
            ' effective)'
          : '')
      : 'virtual-gui instance limit reached (' +
        String(admission.used) +
        '/' +
        String(admission.limit) +
        ')',
    fix: overMemory
      ? 'free about ' +
        gib(shortBy) +
        ' (close applications or stop a virtual-gui session), then retry'
      : 'stop an existing virtual-gui session, or raise features.virtualGuiMax ' +
        '(env DSH_BLENDER_VIRTUAL_GUI_MAX) within 1-16',
    fallback: {
      kind: 'degraded',
      summary: 'no extra Blender process was started; reuse or stop an existing session',
    },
    evidence: {
      used: admission.used,
      limit: admission.limit,
      configured: limits.configured,
      low_resource: admission.low_resource,
      reason: admission.reason,
      limit_reason: limits.reason,
      free: admission.free,
      per_instance: admission.per_instance_bytes,
      reserve: admission.reserve_host_bytes,
      required: admission.required_bytes,
      // S-5c: what the running jobs reserved, and the free figure left over.
      job_mem: admission.job_mem_bytes,
      effective_free: admission.effective_free,
    },
  })
}

export class VirtualGuiLifecycle {
  private readonly host: VirtualGuiHost
  private readonly selectProvider: ProviderSelector
  /** Pending post-ready budget rechecks, keyed by session id (S-5b). */
  private readonly rechecks = new Map<string, ReturnType<typeof setTimeout>>()
  /**
   * 已经预留、还没进会话表的实例名（#31 PR2 配额记账）。
   *
   * 没有它，两个并发 start 各自读到 used=limit-1 就会各起一个进程 —— 池的上限在
   * spawn 期间是虚的。预留从拿到 instanceId 起、到 addSession 之后才撤，中间的空窗
   * 也算占用；finally 里一定撤，失败路径不会漏账。
   */
  private readonly inflight = new Set<string>()

  constructor(host: VirtualGuiHost, selectProvider: ProviderSelector = () => null) {
    this.host = host
    this.selectProvider = selectProvider
  }

  /** 池占用：会话表里的实例 + 正在 spawn 的预留（配额与内存预算共用同一个口径）。 */
  private usedSlots(): number {
    return this.host.virtualGuiCount() + this.inflight.size
  }

  async start(
    caller: CallerIdentity,
    opts: VirtualGuiStartOptions = {},
  ): Promise<SessionResult<{ session: Record<string, unknown> }>> {
    const capability = this.host.display()
    // 配额先说话：名额已经满了就不该去问人、更不该起进程。回执是结构化的
    // evidence.reason=virtual_gui_quota（不是静默排队）——没有多起一个 Blender。
    const quota = poolQuota('virtual-gui', this.usedSlots())
    if (!quota.ok) return poolQuotaFailure(quota)
    const gated = await startVirtualGuiGate({
      caller,
      kind: opts.kind,
      consentToken: opts.consentToken,
      capability,
      existing: this.host.findForCaller(caller),
      waitMs: opts.waitMs,
    })
    if (!gated.ok) return gated
    const limits = this.host.limits()
    // The registry's effective limit is the structural ceiling: it is what every
    // other surface (consent panel, status) advertises, so a deliberately
    // lowered cap is never raised here. Under it, the budget decides with the
    // free memory read right now — not with a value cached at startup (S-5) —
    // after reserving what the running jobs hold (S-5c).
    const admission = admitVirtualGui({
      used: this.usedSlots(),
      configured: Math.min(limits.limit, limits.configured),
      freeMemBytes: limits.free_mem_bytes,
      totalMemBytes: limits.total_mem_bytes,
      jobMemBytes: jobReservationBytes(this.host),
    })
    if (!admission.ok) return capacityFailure(admission, limits)
    const provider = this.selectProvider(capability)
    if (!provider)
      return fail(
        'provider_unavailable',
        'config',
        'virtual-gui is ready but this build selected no startable provider',
        capability.fix || 'enable a display provider or use user-gui / headless render',
        { provider: capability.provider, missing: capability.missing },
      )
    return this.launch(caller, capability, provider, gated)
  }

  /**
   * spawn → 握手 → 入表（配额预留从拿到 instanceId 到入表为止都算占用）。
   *
   * Split out of start() so the gate / quota / admission sequence above stays one
   * readable list of refusals, and so the reservation is released on every exit
   * path (a throwing provider must not hold a slot for the rest of the process).
   */
  private async launch(
    caller: CallerIdentity,
    capability: DisplayCapabilities,
    provider: DisplayProvider,
    gated: VirtualGuiGateSuccess,
  ): Promise<SessionResult<{ session: Record<string, unknown> }>> {
    const instanceId = 'vgui-' + randomUUID().replace(/-/g, '').slice(0, 24)
    this.inflight.add(instanceId)
    try {
      let display: DisplayInstance
      try {
        display = await provider.start({ sessionId: instanceId, instanceId })
      } catch (error) {
        return providerFailure(error, capability)
      }
      // The handshake budget belongs to the waiter; the watch only cuts it short
      // when the provider says the instance is already gone (issue #86).
      const budgetMs = resolveVirtualGuiHandshakeTimeoutMs()
      const waitStartedAt = Date.now()
      const handshake = await awaitVirtualGuiHandshake({
        wait: this.host,
        provider,
        display,
        instanceId,
        timeoutMs: budgetMs,
      })
      if (handshake) {
        await this.dispose(display, provider)
        return handshakeDiagnostics(handshake, {
          instanceId,
          display,
          budgetMs,
          waitedMs: Date.now() - waitStartedAt,
        })
      }
      const session = this.readySession(caller, instanceId, display, provider)
      this.host.addSession(session)
      this.scheduleRecheck(session)
      // consent_source 说明这次为什么被允许（policy / token / human approval）。
      // existing_user_gui 是门对「本次启动不必听命的 user-gui」的三态说明：没有它，
      // policy=allow 会静默成功，调用方分不清「没别人」和「有别人但不管你」。
      return {
        ok: true,
        session: {
          ...sessionView(session),
          consent_source: gated.consent_source,
          ...(gated.existing_user_gui ? { existing_user_gui: gated.existing_user_gui } : {}),
        },
      }
    } finally {
      this.inflight.delete(instanceId)
    }
  }

  /**
   * The ready session record for one spawned instance.
   *
   * Ownership: the starter owns the window it spawned (S-6) — a subagent keeps it
   * for a full job wait instead of the generic 30 s, a main agent keeps 30 min.
   * Split out of start() so the pre-spawn / admission / receipt flow stays one
   * readable sequence and this literal keeps its per-field comments.
   */
  private readySession(
    caller: CallerIdentity,
    instanceId: string,
    display: DisplayInstance,
    provider: DisplayProvider,
  ): SessionRecord {
    const now = Date.now()
    return {
      id: 'virtual-gui:' + instanceId,
      kind: 'virtual-gui',
      instanceId,
      status: 'ready',
      owner: ownerOf(
        caller,
        caller.role === 'subagent' ? VIRTUAL_GUI_SUBAGENT_OWNER_STALE_MS : undefined,
      ),
      agents: new Map(),
      grants: new Map(),
      paused: false,
      pausedAt: null,
      activePy: null,
      humanEdits: new Map(),
      humanModifiedAt: null,
      humanLocks: new Map(),
      humanObserved: new Map(),
      display,
      provider,
      createdAt: now,
      lastActivityAt: now,
    }
  }

  async stop(
    caller: CallerIdentity,
    sessionId?: string,
  ): Promise<SessionResult<{ stopped: boolean; cleanup?: SessionCleanup }>> {
    const session = sessionId
      ? this.host.getSession(String(sessionId))
      : this.host.findForCaller(caller)
    if (!session) return { ok: true, stopped: false }
    if (session.kind !== 'virtual-gui') {
      return fail(
        'invalid_params',
        'session',
        'stop does not control a user-started Blender',
        'close Blender yourself; stop only manages virtual-gui',
        { sessionId: session.id },
      )
    }
    // 归属过期（owner 被 prune 清掉）的会话没有主人：谁都能停，否则只能杀进程。
    if (session.owner && !ownerMatches(session.owner, caller)) {
      return fail(
        'session_in_use',
        'session',
        'only the owning DSH session can stop this virtual-gui session',
        'ask the owner to stop it',
        { sessionId: session.id },
      )
    }
    if (!session.owner) session.owner = ownerOf(caller)
    this.host.removeSession(session.id)
    const cleanup = await this.disposeSession(session)
    return { ok: true, stopped: true, cleanup }
  }

  /**
   * Stop a virtual-gui session whose owner no longer exists (best effort).
   *
   * This is the single teardown choke point (stop / release / disposeAll /
   * instance-gone all land here), so a pending budget recheck is cancelled first:
   * a timer that outlived its session would price an instance that no longer
   * exists and could mark a stopped record degraded.
   */
  async disposeSession(session: SessionRecord): Promise<SessionCleanup> {
    this.cancelRecheck(session.id)
    const display = session.display
    if (session.provider && display) await this.dispose(display, session.provider)
    // 停完再敲一次门：providers 说 stop 了不等于进程树清干净了（#31 PR2）。
    const cleanup = await verifyCleanup(display)
    session.display = null
    session.provider = null
    session.status = 'stopped'
    session.cleanup = cleanup
    return cleanup
  }

  /** Arm the post-ready budget recheck (S-5b); replaces any pending one. */
  private scheduleRecheck(session: SessionRecord): void {
    this.cancelRecheck(session.id)
    const timer = setTimeout(() => {
      this.rechecks.delete(session.id)
      this.recheckBudget(session)
    }, VIRTUAL_GUI_BUDGET_RECHECK_MS)
    // Accounting must never be a reason for the process to stay alive.
    const unref = (timer as unknown as { unref?: () => void }).unref
    if (typeof unref === 'function') unref.call(timer)
    this.rechecks.set(session.id, timer)
  }

  /** Drop a pending recheck (stop / release / dispose). */
  private cancelRecheck(sessionId: string): void {
    const timer = this.rechecks.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.rechecks.delete(sessionId)
  }

  /**
   * Price the instance again once it is real.
   *
   * The same budget admitVirtualGui runs before a spawn, but with the free memory of now and the
   * count that includes this instance: "no" means the machine can no longer pay for one more window,
   * which is exactly the pressure this instance added. The verdict is recorded on the session and
   * never stops the process — the caller may be mid-scene, and accounting is not a kill switch.
   */
  private recheckBudget(session: SessionRecord): void {
    if (session.status !== 'ready') return
    // A session removed without disposeSession (registry restart) must not be
    // resurrected by a stale timer.
    if (this.host.getSession(session.id) !== session) return
    const limits = this.host.limits()
    const admission = admitVirtualGui({
      used: this.host.virtualGuiCount(),
      configured: Math.min(limits.limit, limits.configured),
      freeMemBytes: limits.free_mem_bytes,
      totalMemBytes: limits.total_mem_bytes,
      jobMemBytes: jobReservationBytes(this.host),
    })
    // Only memory pressure is a degradation of this instance; 'limit' means the
    // operator's cap was reached, which is the cap working, not a shortfall.
    if (admission.reason !== 'memory') return
    session.degradation = {
      reason: 'memory',
      at: Date.now(),
      free: admission.free,
      required: admission.required_bytes,
      limit: admission.limit,
    }
  }

  private async dispose(display: DisplayInstance, provider: DisplayProvider): Promise<void> {
    try {
      await provider.stop(display)
    } catch (error) {
      // The failure path must still report the original start error; the stop
      // attempt is recorded by the provider/helper logs instead.
    }
  }
}

/** Poll the Gateway instance list so a caller can inject a cheaper waiter in tests. */
export async function waitForAddonInstance(
  instances: () => InstanceRef[],
  instanceId: string,
  timeoutMs: number,
): Promise<boolean> {
  const t0 = Date.now()
  const deadline = t0 + timeoutMs
  let ready = instances().some((x) => x.instanceId === instanceId && x.ready)
  while (!ready && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, HANDSHAKE_POLL_MS))
    ready = instances().some((x) => x.instanceId === instanceId && x.ready)
  }
  // 这段是真阻塞（virtual-gui 的 addon 握手最长 30 s）。不记在这里，
  // 一次 addon_handshake_timeout 就会表现成「ms=30125、wait_ms=0、exec_ms=0」。
  addTraceWaitMs(Date.now() - t0)
  return ready
}