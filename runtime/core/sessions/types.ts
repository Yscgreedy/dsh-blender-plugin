// GUI session registry: ownership, scope grants, presence, and the session-level guard every
// Gateway write route goes through.
//
// Intentionally in-memory: a Gateway restart rebuilds it from addon handshakes. No scene data
// lives here — presence only keeps caller-visible view poses and labels.

import { availabilityFailure } from '../availability.js'
import type { AvailabilityFailure } from '../availability.js'
import type { ScopeSpec } from './scopes.js'
import type { DisplayInstance, DisplayProvider } from '../../display/types.js'

/**
 * Main-agent ownership TTL. A main agent that attaches then waits for a subagent round lost
 * ownership at the old 120 s (status said owner=null while grants still said session_in_use),
 * so it gets 30 min; subagents keep their 30 s window and a same-host main can force-release.
 *
 * Ownership is renewed by calls that reach the session (attach/claim/heartbeat, session views,
 * authorized writes). There is deliberately no Gateway-side heartbeat timer: renewing on a
 * timer would keep a dead caller's ownership alive forever. The TTL windows are measured
 * against the last such call.
 */
export const OWNER_TTL_MS = 1_800_000
/**
 * A subagent owner is reclaimed much faster than a main agent: it is short-lived and calls tools
 * continuously, so 30 s of silence means it is gone. One that crashed mid-probe otherwise kept
 * answering session_in_use (even force=true) until DSH restarted.
 */
export const OWNER_STALE_SUBAGENT_MS = 30_000
/** Default grant lifetime (10 min) and the hard cap a caller may request. */
export const GRANT_TTL_MS = 600_000
export const GRANT_HEARTBEAT_MS = 60_000
export const GRANT_TTL_MAX_MS = 3_600_000
export const PY_WAIT_MAX_MS = 5_000

export type SessionKind = 'user-gui' | 'virtual-gui'
export type SessionStatus = 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed'

export interface CallerIdentity {
  hostId: string
  dshSessionId: string
  agentId: string
  parentAgentId?: string
  parentSessionId?: string
  rootSessionId?: string
  workspace?: string
  role?: 'main' | 'subagent'
  callId?: string
  turnId?: string
  displayName?: string
  color?: string
}

export interface InstanceRef {
  instanceId: string
  kind?: string
  ready: boolean
  project?: string
}

export interface ViewPose {
  viewpoint: 'viewport' | 'camera' | 'custom'
  from?: [number, number, number]
  lookAt?: [number, number, number]
  lens?: number
  ortho?: boolean
  orthoScale?: number
  camera?: string
  frame?: number
  viewMatrix?: number[]
  followUser?: boolean
  updatedAt: number
}

export interface AgentPresence {
  caller: CallerIdentity
  attachedAt: number
  lastSeen: number
  view: ViewPose | null
  selected: string[]
  activity: string
  color: string
  displayName: string
}

export type HumanEditKind = 'object' | 'collection' | 'material' | 'node_tree' | 'world'

/** One object/collection/datablock the human changed since the last mark_read. */
export interface HumanEdit {
  kind: HumanEditKind
  name: string
  revision: number
  at: number
  /**
   * Membership reported by the add-on: for an object record its collections, for a collection
   * record its members. This is what keeps the human_modified intersection object-level — a
   * member conflicts, a sibling does not.
   */
  members?: string[]
  /** Why the Gateway classified this record as data (add-on evidence + host decision). */
  reason?: string
  /** True when the human deleted this object (#56). */
  deleted?: boolean
  /** Blender node_tree type (ShaderNodeTree / CompositorNodeTree / GeometryNodeTree). */
  treeType?: string
}

/**
 * A record the Gateway observed but does not block on: edits produced inside an agent command
 * window, or add-on records whose evidence says "observation". They stay visible so a human edit
 * that raced an agent command is not silently lost.
 */
export interface HumanObserved {
  kind: HumanEditKind | 'view'
  name: string
  at: number
  reason: string
}

/**
 * One object/collection the human fenced off from agent writes (#27).
 *
 * A lock is an explicit declaration, not a dirty set: it survives mark_read and
 * only unlock (or the human) removes it.
 */
export interface HumanLock {
  kind: 'object' | 'collection'
  name: string
  at: number
  note: string | null
  /** 'human' locks cannot be released by an agent (human_action_required). */
  origin: 'human' | 'agent'
}

export interface GrantRecord {
  id: string
  sessionId: string
  holder: CallerIdentity
  grantedBy: CallerIdentity
  scopes: ScopeSpec[]
  createdAt: number
  heartbeatAt: number
  expiresAt: number
}

export interface Owner {
  hostId: string
  dshSessionId: string
  agentId: string
  claimedAt: number
  heartbeatAt: number
  /** Who claimed it: a subagent owner is reclaimed after 30 s without a call. */
  role?: 'main' | 'subagent'
  parentAgentId?: string
  /**
   * Per-record stale window override. The role default answers "what kind of agent owns this",
   * not "what is it doing right now": a subagent holding the virtual-gui it started works
   * through a 120 s tool wait, so that record gets 5 min instead of 30 s. Absent = role default.
   * Every consumer (prune, receipts, stale_after_ms) reads it through ownerStaleMs, so they
   * cannot disagree.
   */
  staleMs?: number
}

/**
 * Post-ready budget verdict for one virtual-gui session.
 *
 * Admission is a pre-spawn prediction; five seconds after the window is ready the same budget is
 * re-run with the free memory of that moment and the instance count that now includes it. The
 * verdict is recorded here and nowhere else: the instance keeps running (a scene lives in it),
 * and this field is what lets the next admission and the session view speak from measurement.
 */
export interface SessionDegradation {
  /**
   * Why the instance is over budget. Only memory pressure counts: a 'limit' verdict just means
   * virtualGuiMax is doing its job (at limit=1 every session would be branded degraded), so it is
   * not recorded — the cap is already visible in `limit` and the admission receipt.
   */
  reason: 'memory'
  /** When the recheck ran (epoch ms). */
  at: number
  /** Free memory measured at that moment (0 = the platform did not report it). */
  free: number
  /** Budget the next instance would need then: (used + 1) * per-instance + reserve. */
  required: number
  /** Structural ceiling that applied at that moment. */
  limit: number
}

/**
 * 一次 teardown 的进程清理回执（#31 PR2）。
 *
 * 「停掉了」和「进程树清干净了」不是一件事：provider.stop() 只负责关 helper，
 * 隐藏 Blender 到底退没退要停完再敲一次门（orphan-check.ts）。三态，不两态：
 * unknown 表示这次拿不到可核对的 pid —— 那是 degraded，不是通过。
 */
export interface SessionCleanup {
  /** 被检查的进程（provider 报告的 Blender pid；null = 没报告）。 */
  pid: number | null
  verdict: 'clean' | 'orphaned' | 'unknown'
  alive: boolean
  /** 判定窗口结束时仍在活的 pid（只有 pid 本身能被确证，不编造子进程）。 */
  orphans: number[]
  waited_ms: number
  at: number
  detail: string
}

/**
 * Human-side signals of one session, redacted to names/revisions.
 *
 * Two questions, two keys: `humanModified` = what the human changed and an agent must re-read,
 * `humanLocked` = what the human fenced off. Kept out of `sessionView` so that body stays a
 * projection list instead of a nested formatter.
 */
function humanSignalView(s: SessionRecord): {
  humanLocked: Record<string, unknown> | null
  humanModified: Record<string, unknown> | null
  humanObserved: Record<string, unknown> | null
} {
  const locked = s.humanLocks.size ? [...s.humanLocks.values()] : []
  const edits = s.humanEdits.size ? [...s.humanEdits.values()] : []
  const observed = s.humanObserved.size ? [...s.humanObserved.values()] : []
  return {
    humanObserved: observed.length
      ? {
          at: Math.max(...observed.map((row) => row.at)),
          count: observed.length,
          items: observed.slice(-8).map((row) => ({
            kind: row.kind,
            name: row.name,
            reason: row.reason,
          })),
        }
      : null,
    humanLocked: locked.length
      ? {
          at: Math.max(...locked.map((lock) => lock.at)),
          objects: locked
            .filter((lock) => lock.kind === 'object')
            .map((lock) => ({ name: lock.name, note: lock.note })),
          collections: locked
            .filter((lock) => lock.kind === 'collection')
            .map((lock) => ({ name: lock.name, note: lock.note })),
        }
      : null,
    humanModified: edits.length
      ? (() => {
          const mats = edits
            .filter((edit) => edit.kind === 'material')
            .map((edit) => ({ name: edit.name, revision: edit.revision }))
          const trees = edits
            .filter((edit) => edit.kind === 'node_tree')
            .map((edit) => ({ name: edit.name, revision: edit.revision }))
          const worlds = edits
            .filter((edit) => edit.kind === 'world')
            .map((edit) => ({ name: edit.name, revision: edit.revision }))
          return {
            at: s.humanModifiedAt,
            objects: edits
              .filter((edit) => edit.kind === 'object')
              .map((edit) => ({
                name: edit.name,
                revision: edit.revision,
                ...(edit.deleted ? { deleted: true } : {}),
              })),
            collections: edits
              .filter((edit) => edit.kind === 'collection')
              .map((edit) => ({ name: edit.name, revision: edit.revision })),
            ...(mats.length ? { materials: mats } : {}),
            ...(trees.length ? { node_trees: trees } : {}),
            ...(worlds.length ? { worlds } : {}),
          }
        })()
      : null,
  }
}

export interface SessionRecord {
  id: string
  kind: SessionKind
  instanceId: string | null
  status: SessionStatus
  owner: Owner | null
  agents: Map<string, AgentPresence>
  grants: Map<string, GrantRecord>
  paused: boolean
  pausedAt: number | null
  activePy: { caller: CallerIdentity; startedAt: number } | null
  humanEdits: Map<string, HumanEdit>
  humanModifiedAt: number | null
  /** Object/collection collaboration fences declared by the human (#27). */
  humanLocks: Map<string, HumanLock>
  /** Facts observed but not blocked on (agent-window edits, observations). */
  humanObserved: Map<string, HumanObserved>
  /** Set for virtual-gui: the provider handle and the provider that owns it. */
  display: DisplayInstance | null
  provider: DisplayProvider | null
  createdAt: number
  lastActivityAt: number
  /** Post-ready budget verdict (S-5b); absent = the budget still holds. */
  degradation?: SessionDegradation | null
  /** Last teardown's process cleanup verdict (#31 PR2); absent = never torn down. */
  cleanup?: SessionCleanup | null
}

export type SessionResult<T> = ({ ok: true } & T) | AvailabilityFailure

export const COLORS = ['#4C8DFF', '#FF6B6B', '#2FBF71', '#F5A623', '#9B59B6', '#20B2AA']

export function fail(
  code: string,
  stage: 'config' | 'session' | 'queue',
  rootCause: string,
  fix: string,
  evidence: Record<string, unknown> = {},
): AvailabilityFailure {
  return availabilityFailure({
    stage,
    code,
    rootCause,
    fix,
    fallback: { kind: 'unavailable', summary: 'operation unavailable' },
    evidence,
  })
}

export function callerKey(c: CallerIdentity): string {
  return [c.hostId, c.dshSessionId, c.agentId].map((x) => String(x || '')).join('|')
}

/**
 * A grant holder may have been recorded with the parent's dshSessionId when the
 * grant named only target_agent_id (DSH gives the subagent its own session id).
 * Host + agentId is the stable identity for that case; an exact callerKey still
 * wins for every other caller.
 */
export function callerMatchesHolder(holder: CallerIdentity, c: CallerIdentity): boolean {
  if (callerKey(holder) === callerKey(c)) return true
  return (
    String(holder.hostId || '') === String(c.hostId || '') &&
    !!holder.agentId &&
    String(holder.agentId) === String(c.agentId || '')
  )
}

/**
 * Record one caller as the owner.
 *
 * `staleMs` overrides the role default for this record only (see Owner.staleMs). A non-positive
 * or non-numeric override is dropped rather than written, so a bad caller value can never
 * produce a zero-length window.
 */
export function ownerOf(c: CallerIdentity, staleMs?: number): Owner {
  const override = Number(staleMs)
  return {
    hostId: String(c.hostId || ''),
    dshSessionId: String(c.dshSessionId || ''),
    agentId: String(c.agentId || ''),
    claimedAt: Date.now(),
    heartbeatAt: Date.now(),
    role: c.role === 'main' ? 'main' : 'subagent',
    ...(c.parentAgentId ? { parentAgentId: c.parentAgentId } : {}),
    ...(Number.isFinite(override) && override > 0 ? { staleMs: override } : {}),
  }
}

export function ownerMatches(owner: Owner | null, c: CallerIdentity): boolean {
  return !!owner && owner.hostId === c.hostId && owner.dshSessionId === c.dshSessionId
}

/** Same machine + same DSH session is the strict match (the main agent and its direct agents). */
export function sameHost(owner: Owner | null, c: CallerIdentity): boolean {
  return !!owner && String(owner.hostId || '') === String(c.hostId || '')
}

/**
 * Family = the owner's own DSH session, or a subagent whose parent is that owner.
 *
 * DSH gives a subagent its own dshSessionId, so ownerMatches() alone locks every subagent out.
 * The parent link is evidence that this caller works for the same user in the same workspace;
 * it grants read + viewer presence, never a write.
 */
export function inOwnerFamily(owner: Owner | null, c: CallerIdentity): boolean {
  if (!owner || !sameHost(owner, c)) return false
  if (ownerMatches(owner, c)) return true
  // A main agent of another DSH session is not family, even on the same host.
  if (c.role !== 'subagent') return false
  if (c.parentAgentId) return String(c.parentAgentId) === String(owner.agentId || '')
  return false
}

/** Reads are cross-visible on the same machine (attributed with owner/is_mine). */
export function readableBy(owner: Owner | null, c: CallerIdentity): boolean {
  return sameHost(owner, c)
}

/**
 * Explicit viewer policy: a live owner may share the session read-only with
 * same-host callers (and the owner's own family). This is a deliberate local
 * trust boundary, not a fallback for a failed ownership claim. It grants read
 * and presence only; writes still require ownership or a covering grant.
 */
export function viewerEligible(owner: Owner | null, c: CallerIdentity): boolean {
  return inOwnerFamily(owner, c) || sameHost(owner, c)
}

/**
 * Liveness window for one owner record: the record's own override wins (a subagent holds the
 * virtual-gui it started for 5 min across a long job wait), then the role default (subagent 30 s /
 * main 30 min). prune, release, status and stale_after_ms all ask here, so the reclaim rule and
 * the receipt always describe the same window.
 */
export function ownerStaleMs(owner: Owner | null): number {
  const override = Number(owner?.staleMs)
  if (Number.isFinite(override) && override > 0) return override
  return owner && owner.role === 'subagent' ? OWNER_STALE_SUBAGENT_MS : OWNER_TTL_MS
}

/**
 * True when hostId encodes a local PID (`host-pid-<n>` or `plugin-pid-<n>`)
 * and that process no longer exists (`ESRCH`). Non-PID hostIds stay false.
 */
export function hostPidDead(hostId: string | null | undefined): boolean {
  const m = /^(?:host|plugin)-pid-(\d+)$/.exec(String(hostId || '').trim())
  if (!m) return false
  const pid = Number.parseInt(m[1], 10)
  if (!Number.isFinite(pid) || pid <= 0) return false
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    return code === 'ESRCH'
  }
}

/** True when the owner process is gone or its heartbeat exceeded the liveness window. */
export function ownerStale(owner: Owner | null, now = Date.now()): boolean {
  if (!owner) return false
  if (hostPidDead(owner.hostId)) return true
  return now - Number(owner.heartbeatAt || 0) > ownerStaleMs(owner)
}

export function isMain(session: SessionRecord, c: CallerIdentity): boolean {
  return !!session.owner && session.owner.agentId === c.agentId && ownerMatches(session.owner, c)
}

export function colourFor(key: string): string {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return COLORS[h % COLORS.length] as string
}

export function callerView(c: CallerIdentity): Record<string, unknown> {
  return {
    hostId: c.hostId,
    dshSessionId: c.dshSessionId,
    agentId: c.agentId,
    parentAgentId: c.parentAgentId || null,
    role: c.role || 'subagent',
  }
}

export function grantView(g: GrantRecord): Record<string, unknown> {
  return {
    id: g.id,
    holder: callerView(g.holder),
    grantedBy: callerView(g.grantedBy),
    scopes: g.scopes,
    createdAt: g.createdAt,
    // 续期就是一次「在用」的证据：crew[].last_write_at 直接用这个心跳，不退回 createdAt
    // （additive：既有字段与顺序不变）。
    heartbeatAt: g.heartbeatAt,
    expiresAt: g.expiresAt,
    expiresInMs: Math.max(0, g.expiresAt - Date.now()),
  }
}

/**
 * Reclaim has to be visible while it happens: the complaint was never "no reclaim at all" but
 * "15-20 minutes with no contract". Age + threshold make the countdown mechanical.
 */
function ownerViewOf(s: SessionRecord): Record<string, unknown> | null {
  if (!s.owner) return null
  return {
    hostId: s.owner.hostId,
    dshSessionId: s.owner.dshSessionId,
    agentId: s.owner.agentId,
    parentAgentId: s.owner.parentAgentId || null,
    role: s.owner.role || 'main',
    claimedAt: s.owner.claimedAt,
    heartbeatAt: s.owner.heartbeatAt,
    heartbeat_age_ms: Math.max(0, Date.now() - Number(s.owner.heartbeatAt || 0)),
    stale_after_ms: ownerStaleMs(s.owner),
    stale: ownerStale(s.owner),
    expiresInMs: Math.max(0, s.owner.heartbeatAt + ownerStaleMs(s.owner) - Date.now()),
  }
}

export function sessionView(s: SessionRecord, caller?: CallerIdentity): Record<string, unknown> {
  const ownerView = ownerViewOf(s)
  const isMine = !!caller && (ownerMatches(s.owner, caller) || inOwnerFamily(s.owner, caller))
  const hasGrant =
    !!caller &&
    !!s.owner &&
    [...s.grants.values()].some((g) => callerMatchesHolder(g.holder, caller))
  return {
    id: s.id,
    kind: s.kind,
    instanceId: s.instanceId,
    status: s.status,
    /** Ownership attribution: never let a caller mistake someone else's scene for its own. */
    is_mine: caller ? isMine : null,
    readable: caller ? readableBy(s.owner, caller) : null,
    borrowed: caller ? readableBy(s.owner, caller) && !isMine : null,
    read_only: caller ? readableBy(s.owner, caller) && !isMine : null,
    has_grant: caller ? hasGrant : null,
    owner: ownerView,
    ...(!s.owner && s.agents.size
      ? {
          owner_expired: true,
          note: 'owner heartbeat expired: call blender_session action=attach to reclaim; grants keep their own TTL',
        }
      : {}),
    ...(s.owner && ownerStale(s.owner)
      ? {
          reclaim:
            'owner heartbeat is stale (age ' +
            String(Math.max(0, Date.now() - Number(s.owner.heartbeatAt || 0))) +
            ' ms > ' +
            String(ownerStaleMs(s.owner)) +
            ' ms): a same-host main agent can call blender_session action=release session_id=' +
            s.id +
            ' force=true',
        }
      : {}),
    paused: s.paused,
    agents: [...s.agents.values()].map((a) => ({
      agent: callerView(a.caller),
      displayName: a.displayName,
      color: a.color,
      attachedAt: a.attachedAt,
      lastSeen: a.lastSeen,
      view: a.view,
      selected: a.selected,
      activity: a.activity,
    })),
    grants: [...s.grants.values()].map(grantView),
    activePy: s.activePy
      ? { holder: callerView(s.activePy.caller), startedAt: s.activePy.startedAt }
      : null,
    display: s.display
      ? {
          id: s.display.id,
          provider: s.display.provider,
          display: s.display.display,
          pid: s.display.pid,
        }
      : null,
    // Additive: only a virtual-gui whose post-ready recheck failed carries it.
    ...(s.degradation ? { degradation: s.degradation } : {}),
    ...humanSignalView(s),
    createdAt: s.createdAt,
    lastActivityAt: s.lastActivityAt,
  }
}
