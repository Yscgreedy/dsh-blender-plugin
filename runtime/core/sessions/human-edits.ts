// Human-edit conflict tracking for 3.1 GUI sessions.
//
// The add-on reports object/collection names changed outside an agent command.
// The write gate turns those records into human_modified until the agent
// re-reads and marks the matching scope as read.
//
// #27 协作安全：粒度是**对象身份**，不是"整场景被人碰过"。
//   * 观察态（切可见性、视图层 / 排除、活动相机）在 addon 侧带上证据上报；本模块的
//     `decideHumanEvent` 是**唯一的分类决策**：证据里仍有数据标志、或快照被截断时，
//     addon 标成 view 的条目会被提升回数据改动 —— addon 标错也能被还原。
//   * 集合成员关系（对象 → 所属集合、集合 → 成员对象）由 addon 随记录一起报；
//     同一个 `overlaps` 判定服务 human_modified 与协作锁，两个方向都能求交（评审要求：与 human_modified 共用同一判定）。
//   * 人类显式声明的协作锁（humanLocks）是另一条独立信号：锁住的区域直接拒写，
//     mark_read 不会替人拆锁；agent 不能拆人类建的锁（评审要求：锁的归属）。
import { parseScopes } from './scopes.js'
import type { ScopeSpec } from './scopes.js'
import { callerKey, fail, ownerMatches } from './types.js'
import type {
  CallerIdentity,
  HumanEdit,
  HumanEditKind,
  HumanLock,
  HumanObserved,
  SessionRecord,
  SessionResult,
} from './types.js'

const VALID_EDIT_KINDS = new Set<string>(['object', 'collection', 'material', 'node_tree', 'world'])

/**
 * Membership cap. The single source is `HUMAN_EDIT_MEMBER_LIMIT` in
 * `extension/dsh_blender_bridge/protocol.py`; a contract test compares the two so
 * the add-on and the Gateway cannot drift (#27：证据可由 host 复核).
 */
export const MAX_MEMBERS = 32

/** Observed (non-blocking) records kept per session; the view shows the tail. */
const MAX_OBSERVED = 64

export type HumanEventBucket = 'edit' | 'observed' | 'ignore'

export interface HumanEditInput {
  kind?: unknown
  name?: unknown
  revision?: unknown
  /** object 记录：该对象所属的集合名（addon 从 users_collection 取）。 */
  collections?: unknown
  /** collection 记录：该集合的成员对象名（addon 从 collection.objects 取）。 */
  objects?: unknown
  /** 'human' | 'agent_window'（agent 命令窗口内的改动：记账但不拦，agent 窗口不丢事件）。 */
  origin?: unknown
  approximate?: unknown
  /**
   * true = the add-on put this record in its `views` array ("I classified it as an
   * observation"). Provenance comes from the array, not from `kind`, so a promoted
   * observation still carries the real object/collection identity.
   */
  observed?: unknown
  /** True when the human deleted this object (#56). */
  deleted?: unknown
  /** Blender node_tree type (#56). */
  tree_type?: unknown
  /** addon 的分类证据，见 activity.py 的 `evidence`。 */
  evidence?: unknown
}

/** The receipt shape of one declared lock. */
export interface HumanLockView {
  kind: HumanLock['kind']
  name: string
  at: number
  note: string | null
  origin: HumanLock['origin']
}

/** The add-on's classification evidence, as far as the Gateway reads it. */
interface Signals {
  reason: string
  data: string[]
  view: string[]
  degraded: string
}

function editKey(kind: string, name: string): string {
  return kind + ':' + name
}

function stringList(value: unknown, cap = MAX_MEMBERS): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const name = String(item === undefined || item === null ? '' : item).trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push(name)
    if (out.length >= cap) break
  }
  return out
}

/** Read the add-on's evidence object without trusting its shape. */
function readSignals(value: unknown): Signals | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rec = value as Record<string, unknown>
  return {
    reason: String(rec.reason || rec.decision || ''),
    data: stringList(rec.data_flags),
    view: stringList(rec.view_signals),
    degraded: String(rec.degraded || ''),
  }
}

/**
 * The single classification decision for one add-on record (#27：证据可由 host 复核).
 *
 * The add-on sends facts (data flags / changed view fingerprints / truncation);
 * this function decides. A record the add-on called an observation is **promoted
 * back to a data edit** when the facts still carry a data flag or a truncated
 * snapshot, and a record produced inside an agent command window is kept as
 * non-blocking evidence (an agent must not block itself on its own writes).
 */
export function decideHumanEvent(
  kind: unknown,
  item: HumanEditInput,
): { bucket: HumanEventBucket; reason: string } {
  const signals = readSignals(item.evidence)
  const rawOrigin = String(item.origin || '')
  const approximate = item.approximate === true || rawOrigin === 'agent_window'
  const observedReason = signals?.reason || ''
  if (!VALID_EDIT_KINDS.has(String(kind)) && kind !== 'view') {
    return { bucket: 'ignore', reason: 'unknown_kind' }
  }
  if (approximate) return { bucket: 'observed', reason: 'agent_window' }
  const degraded = signals?.degraded || ''
  const fromViews = item.observed === true || kind === 'view'
  if (fromViews) {
    if (degraded) return { bucket: 'edit', reason: 'degraded:' + degraded }
    if (signals && signals.data.length)
      return { bucket: 'edit', reason: 'promoted:' + signals.data.join(',') }
    return { bucket: 'observed', reason: observedReason || 'view' }
  }
  // A record the add-on already labelled as data stays data: without evidence the
  // host cannot second-guess it, and dropping it would be the unsafe direction.
  if (!signals) return { bucket: 'edit', reason: 'unverified' }
  if (signals.data.length) return { bucket: 'edit', reason: 'data:' + signals.data.join(',') }
  if (degraded) return { bucket: 'edit', reason: 'degraded:' + degraded }
  return { bucket: 'edit', reason: observedReason || 'data' }
}

/** Apply one add-on event to every session bound to that instance. */
export function applyHumanEditsToSessions(
  sessions: Map<string, SessionRecord>,
  instanceId: unknown,
  edits: HumanEditInput[],
): number {
  const id = String(instanceId || '')
  if (!id) return 0
  let recorded = 0
  for (const session of sessions.values()) {
    if (session.instanceId === id) recorded += recordHumanEdits(session, edits)
  }
  return recorded
}

/** find session for caller (same rule as the registry's attach lookup). */
function sessionFor(sessions: Map<string, SessionRecord>, c: CallerIdentity, sessionId?: string) {
  if (sessionId) return sessions.get(String(sessionId)) || null
  for (const session of sessions.values()) {
    if (ownerMatches(session.owner, c)) return session
    if (session.agents.has(callerKey(c))) return session
  }
  return null
}

/**
 * The panel has no agent identity, so it names the session or takes the only one.
 *
 * Two attached windows without an explicit session id is ambiguous — the panel must
 * say which one, exactly like `attach` does (#27).
 */
function humanSession(
  sessions: Map<string, SessionRecord>,
  sessionId?: string,
): SessionRecord | SessionResult<{ session: SessionRecord }> | null {
  if (sessionId) return sessions.get(String(sessionId)) || null
  const live = [...sessions.values()]
  if (live.length === 1) return live[0]
  if (!live.length) return null
  return fail(
    'session_ambiguity',
    'session',
    'more than one GUI session is attached',
    'the panel must pass sessionId; agent calls resolve by ownership',
    { sessions: live.map((session) => session.id) },
  )
}

/**
 * Resolve the session a lock/unlock/mark_read acts on, with the ownership rule.
 *
 * `human` skips the agent-ownership check: the human is the window's real owner, so
 * a panel action (loopback, no DSH headers) is allowed on a session an agent holds.
 */
function writableSession(
  sessions: Map<string, SessionRecord>,
  c: CallerIdentity,
  sessionId?: string,
  human = false,
): SessionResult<{ session: SessionRecord }> {
  const session = human ? humanSession(sessions, sessionId) : sessionFor(sessions, c, sessionId)
  if (session && 'ok' in session) return session
  if (!session)
    return fail('session_not_found', 'session', 'the session does not exist', 'attach first', {})
  if (!human && !ownerMatches(session.owner, c))
    return fail(
      'session_in_use',
      'session',
      'another DSH session owns this GUI session',
      'wait for the owner to release it',
      { sessionId: session.id },
    )
  return { ok: true, session }
}

/** Clear human-edit records the caller has re-read. */
export function markHumanRead(
  sessions: Map<string, SessionRecord>,
  c: CallerIdentity,
  sessionId: string | undefined,
  scopes: unknown,
): SessionResult<{ cleared: number }> {
  const resolved = writableSession(sessions, c, sessionId)
  if (!('session' in resolved)) return resolved
  return { ok: true, cleared: clearHumanEdits(resolved.session, parseScopes(scopes)) }
}

/** Merge edits from one add-on instance; newest revision wins. */
export function recordHumanEdits(
  session: SessionRecord,
  edits: HumanEditInput[],
  now = Date.now(),
): number {
  let recorded = 0
  for (const edit of edits) {
    const decision = decideHumanEvent(edit.kind, edit)
    if (decision.bucket === 'ignore') continue
    const kind: HumanEditKind = VALID_EDIT_KINDS.has(String(edit.kind))
      ? (edit.kind as HumanEditKind)
      : 'object'
    const name = String(edit.name || '').trim()
    if (!name) continue
    const key = editKey(kind, name)
    if (decision.bucket === 'observed') {
      rememberObserved(session, key, kind, name, decision.reason, now)
      continue
    }
    const previous = session.humanEdits.get(key)
    const revision = Number.isFinite(Number(edit.revision))
      ? Number(edit.revision)
      : previous
        ? previous.revision + 1
        : 1
    if (previous && previous.revision > revision) continue
    const reported =
      kind === 'object' || kind === 'collection'
        ? stringList(kind === 'object' ? edit.collections : edit.objects)
        : []
    const members = mergeMembers(previous?.members, reported)
    const evRec =
      edit.evidence && typeof edit.evidence === 'object'
        ? (edit.evidence as Record<string, unknown>)
        : null
    const treeType = String(edit.tree_type || evRec?.tree_type || '').trim()
    const deleted = edit.deleted === true || evRec?.deleted === true
    session.humanEdits.set(key, {
      kind,
      name,
      revision,
      at: now,
      reason: decision.reason,
      ...(members.length ? { members } : {}),
      ...(deleted ? { deleted: true } : {}),
      ...(treeType ? { treeType } : {}),
    })
    recorded += 1
  }
  if (recorded) session.humanModifiedAt = now
  return recorded
}

function rememberObserved(
  session: SessionRecord,
  key: string,
  kind: HumanObserved['kind'],
  name: string,
  reason: string,
  now: number,
): void {
  if (!session.humanObserved.has(key) && session.humanObserved.size >= MAX_OBSERVED) {
    const first = session.humanObserved.keys().next().value
    if (first !== undefined) session.humanObserved.delete(first)
  }
  session.humanObserved.set(key, { kind, name, at: now, reason })
}

/**
 * Membership is monotonic: a later revision that omits it keeps what is already
 * known (an add-on older than this slice sends no membership at all, and losing
 * the relation on every revision would silently widen the blind spot).
 */
function mergeMembers(previous: string[] | undefined, next: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const name of [...(previous || []), ...next]) {
    if (seen.has(name)) continue
    seen.add(name)
    out.push(name)
    if (out.length >= MAX_MEMBERS) break
  }
  return out
}

interface Family {
  collectionsOf: Map<string, Set<string>>
  objectsOf: Map<string, Set<string>>
}

/**
 * The known membership of the scene, learned from the add-on's records.
 *
 * The Gateway never invents scene structure: a relation exists only because the
 * add-on reported the object/collection pair it touched. Unknown pairs stay
 * unknown (a collection lock does not silently fence an object nobody reported).
 */
function membership(session: SessionRecord): Family {
  const collectionsOf = new Map<string, Set<string>>()
  const objectsOf = new Map<string, Set<string>>()
  const add = (map: Map<string, Set<string>>, key: string, value: string) => {
    const set = map.get(key) || new Set<string>()
    set.add(value)
    map.set(key, set)
  }
  for (const edit of session.humanEdits.values()) {
    for (const member of edit.members || []) {
      if (edit.kind === 'object') add(collectionsOf, edit.name, member)
      else add(objectsOf, edit.name, member)
    }
  }
  return { collectionsOf, objectsOf }
}

/** One identity a write scope can touch: an edit record or a lock. */
interface Identity {
  kind: HumanEditKind
  name: string
  members?: string[]
  treeType?: string
}

function datablockOverlaps(identity: Identity, scope: ScopeSpec): boolean {
  const aspect = String(scope.value || '')
  if (identity.kind === 'world') return scope.kind === 'aspect' && aspect === 'world'
  if (identity.kind === 'material') {
    if (scope.kind === 'aspect') return aspect === 'materials'
    return scope.kind === 'object' || scope.kind === 'collection' || scope.kind === 'prefix'
      ? (identity.members || []).includes(aspect)
      : false
  }
  if (scope.kind !== 'aspect') return false
  if (identity.treeType === 'ShaderNodeTree') return aspect === 'materials' || aspect === 'world'
  if (identity.treeType === 'CompositorNodeTree') return aspect === 'compositor'
  if (identity.treeType === 'GeometryNodeTree') return false
  return aspect === 'materials' || aspect === 'compositor' || aspect === 'world'
}

function membersOf(family: Family, identity: Identity): string[] {
  const learned =
    identity.kind === 'object'
      ? family.collectionsOf.get(identity.name)
      : family.objectsOf.get(identity.name)
  return stringList([...(identity.members || []), ...(learned ? [...learned] : [])])
}

/**
 * The one overlap rule shared by human_modified and collaboration locks (#27：human_modified 与锁共用同一判定).
 *
 * `exclusive` covers everything; `aspect:` / `frames:` cover no object identity,
 * so they never collide with an object/collection record — that exemption is part
 * of the contract (a lighting scope is not fenced by an object lock) and is
 * documented in docs/配置参考.md and the sessions spec.
 */
function overlaps(family: Family, identity: Identity, scope: ScopeSpec): boolean {
  if (scope.kind === 'exclusive') return true
  if (identity.kind === 'material' || identity.kind === 'node_tree' || identity.kind === 'world') {
    return datablockOverlaps(identity, scope)
  }
  if (scope.kind === 'aspect' || scope.kind === 'frames') return false
  const value = String(scope.value || '')
  if (!value) return false
  const members = membersOf(family, identity)
  if (scope.kind === 'object') {
    if (identity.kind === 'object') return identity.name === value
    return members.includes(value)
  }
  if (scope.kind === 'collection') {
    if (identity.kind === 'collection') return identity.name === value
    return members.includes(value)
  }
  // prefix: an object-name prefix; a collection matches through its known members.
  return identity.kind === 'object'
    ? identity.name.startsWith(value)
    : members.some((member) => member.startsWith(value))
}

/** Edits the requested write scopes would overwrite; empty means no conflict. */
export function conflictingHumanEdits(session: SessionRecord, scopes: ScopeSpec[]): HumanEdit[] {
  if (!session.humanEdits.size) return []
  const family = membership(session)
  const out = new Map<string, HumanEdit>()
  for (const edit of session.humanEdits.values()) {
    if (scopes.some((scope) => overlaps(family, edit, scope))) {
      out.set(editKey(edit.kind, edit.name), edit)
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** Clear the edits covered by the scopes the caller just re-read. */
export function clearHumanEdits(session: SessionRecord, scopes: ScopeSpec[]): number {
  if (!scopes.some((scope) => scope.kind === 'exclusive') && !scopes.length) {
    session.humanEdits.clear()
    session.humanModifiedAt = null
    return 0
  }
  const family = membership(session)
  let cleared = 0
  for (const [key, edit] of session.humanEdits) {
    if (scopes.some((scope) => overlaps(family, edit, scope))) {
      session.humanEdits.delete(key)
      cleared += 1
    }
  }
  if (!session.humanEdits.size) session.humanModifiedAt = null
  return cleared
}

/** One lock receipt row, stable key order for callers and tests. */
export function humanLockView(lock: HumanLock): HumanLockView {
  return { kind: lock.kind, name: lock.name, at: lock.at, note: lock.note, origin: lock.origin }
}

/** Every lock of the session, insertion order (the human's declaration order). */
export function listHumanLocks(session: SessionRecord): HumanLockView[] {
  return [...session.humanLocks.values()].map(humanLockView)
}

function lockScopeOf(scope: ScopeSpec): { kind: HumanLock['kind']; name: string } | null {
  const name = String(scope.value || '').trim()
  if (!name) return null
  if (scope.kind === 'object' || scope.kind === 'collection') return { kind: scope.kind, name }
  return null
}

/**
 * Declare object/collection collaboration locks.
 *
 * The human (or the agent acting for them) fences a part being refined; every
 * agent write that could touch it is refused with human_locked until the fence is
 * released. Lock scope kinds are object/collection only: "freeze everything" is
 * pause (human-only), and aspect/frames have no object identity to fence.
 */
export function declareHumanLocks(
  sessions: Map<string, SessionRecord>,
  c: CallerIdentity,
  sessionId: string | undefined,
  scopes: unknown,
  note?: string,
  origin: HumanLock['origin'] = 'agent',
  now = Date.now(),
): SessionResult<{ sessionId: string; locked: HumanLockView[] }> {
  const resolved = writableSession(sessions, c, sessionId, origin === 'human')
  if (!('session' in resolved)) return resolved
  const session = resolved.session
  const parsed = parseScopes(scopes)
  if (!parsed.length)
    return fail(
      'invalid_params',
      'session',
      'a collaboration lock needs at least one object:名 or collection:名 scope',
      'call blender_session action=lock scopes=["object:Cube"] (or collection:COL_A)',
      { sessionId: session.id, requested: scopes === undefined ? null : scopes },
    )
  const rejected = parsed.filter((scope) => lockScopeOf(scope) === null)
  if (rejected.length)
    return fail(
      'invalid_params',
      'session',
      'a collaboration lock covers objects or collections, not: ' +
        rejected.map((scope) => scope.kind).join(', '),
      'use object:名 / collection:名 for a lock; a scene-wide freeze is the human pause in the ' +
        'N-panel (agent writes then fail human_paused, reads keep working)',
      { sessionId: session.id, requested: parsed, rejected },
    )
  const label = String(note === undefined || note === null ? '' : note).trim()
  for (const scope of parsed) {
    const lock = lockScopeOf(scope)
    if (!lock) continue
    session.humanLocks.set(editKey(lock.kind, lock.name), {
      kind: lock.kind,
      name: lock.name,
      at: now,
      note: label || null,
      origin,
    })
  }
  return { ok: true, sessionId: session.id, locked: listHumanLocks(session) }
}

/**
 * Release the locks named by the scopes; unlisted locks stay.
 *
 * A human-declared lock is a human decision (#27：锁的归属): an agent that tries
 * to release one gets the same answer as resume — `human_action_required` — while
 * the locks the agent itself declared stay self-serviceable.
 */
export function releaseHumanLocks(
  sessions: Map<string, SessionRecord>,
  c: CallerIdentity,
  sessionId: string | undefined,
  scopes: unknown,
  origin: HumanLock['origin'] = 'agent',
): SessionResult<{ sessionId: string; released: number; locked: HumanLockView[] }> {
  const resolved = writableSession(sessions, c, sessionId, origin === 'human')
  if (!('session' in resolved)) return resolved
  const session = resolved.session
  const parsed = parseScopes(scopes)
  if (!parsed.length)
    return fail(
      'invalid_params',
      'session',
      'unlock needs the scopes to release',
      'call blender_session action=locks to list them, then action=unlock scopes=["object:Cube"]',
      { sessionId: session.id, locked: listHumanLocks(session) },
    )
  const humanOwned = parsed
    .map(lockScopeOf)
    .filter((lock): lock is { kind: HumanLock['kind']; name: string } => lock !== null)
    .filter((lock) => session.humanLocks.get(editKey(lock.kind, lock.name))?.origin === 'human')
  if (origin !== 'human' && humanOwned.length)
    return fail(
      'human_action_required',
      'session',
      'these locks were declared by the human: ' +
        humanOwned.map((lock) => lock.kind + ':' + lock.name).join(', '),
      'only the human can release a human lock: use the Blender panel (or the panel command ' +
        'blender_session action=unlock without agent identity); agent-declared locks stay yours to release',
      {
        sessionId: session.id,
        locked: humanOwned.map((lock) => ({ kind: lock.kind, name: lock.name })),
      },
    )
  let released = 0
  for (const scope of parsed) {
    const lock = lockScopeOf(scope)
    if (!lock) continue
    if (session.humanLocks.delete(editKey(lock.kind, lock.name))) released += 1
  }
  return { ok: true, sessionId: session.id, released, locked: listHumanLocks(session) }
}

/** List the current locks of one session. */
export function humanLocks(
  sessions: Map<string, SessionRecord>,
  c: CallerIdentity,
  sessionId: string | undefined,
): SessionResult<{ sessionId: string; locked: HumanLockView[] }> {
  const resolved = writableSession(sessions, c, sessionId)
  if (!('session' in resolved)) return resolved
  return {
    ok: true,
    sessionId: resolved.session.id,
    locked: listHumanLocks(resolved.session),
  }
}

/** Locks the requested write scopes would touch; empty means the write may proceed. */
export function conflictingHumanLocks(session: SessionRecord, scopes: ScopeSpec[]): HumanLock[] {
  if (!session.humanLocks.size) return []
  const family = membership(session)
  const out = new Map<string, HumanLock>()
  for (const lock of session.humanLocks.values()) {
    if (scopes.some((scope) => overlaps(family, lock, scope))) {
      out.set(editKey(lock.kind, lock.name), lock)
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}
