// Human-edit conflict tracking for 3.1 GUI sessions.
//
// The add-on reports object/collection names changed outside an agent command.
// The write gate turns those records into human_modified until the agent
// re-reads and marks the matching scope as read.
//
// #27 协作安全：粒度是**对象身份**，不是"整场景被人碰过"。
//   * 观察态（切可见性、切视图层、换活动相机）在 addon 侧就不过账，网关只认
//     实质数据改动；万一收到 kind=view 的记录也不进脏集合（旧 addon 兼容）。
//   * 集合成员关系（对象 → 所属集合、集合 → 成员对象）由 addon 随记录一起报；
//     写门的求交因此两个方向都成立：人改了对象 → 集合 scope 被拦，人改了集合
//     → 成员对象的 scope 被拦，同集合的兄弟对象照写不误。
//   * 人类显式声明的协作锁（humanLocks）是另一条独立信号：锁住的区域直接拒写，
//     mark_read 不会替人拆锁。
import { parseScopes } from './scopes.js'
import type { ScopeSpec } from './scopes.js'
import { callerKey, fail, ownerMatches } from './types.js'
import type { CallerIdentity, HumanEdit, HumanLock, SessionRecord, SessionResult } from './types.js'

/** Membership is an advisory identity map: keep it bounded, never trust its size. */
const MAX_MEMBERS = 64

export interface HumanEditInput {
  kind?: unknown
  name?: unknown
  revision?: unknown
  /** object 记录：该对象所属的集合名（addon 从 users_collection 取）。 */
  collections?: unknown
  /** collection 记录：该集合的成员对象名（addon 从 collection.objects 取）。 */
  objects?: unknown
}

/** The receipt shape of one declared lock. */
export interface HumanLockView {
  kind: HumanLock['kind']
  name: string
  at: number
  note: string | null
}

function editKey(kind: string, name: string): string {
  return kind + ':' + name
}

/** Trim, dedupe and cap one membership list; anything unusable is dropped, never guessed. */
function normalizeMembers(value: unknown, cap = MAX_MEMBERS): string[] {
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

/** Resolve the session a lock/unlock/mark_read acts on, with the ownership rule. */
function writableSession(
  sessions: Map<string, SessionRecord>,
  c: CallerIdentity,
  sessionId?: string,
): SessionResult<{ session: SessionRecord }> {
  const session = sessionFor(sessions, c, sessionId)
  if (!session)
    return fail('session_not_found', 'session', 'the session does not exist', 'attach first', {})
  if (!ownerMatches(session.owner, c))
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
    // Observation records (view-state changes: visibility, view layer, active
    // camera) are not data changes; they never dirty the write gate.
    const kind =
      edit.kind === 'collection'
        ? 'collection'
        : edit.kind === 'object'
          ? 'object'
          : edit.kind === 'view'
            ? 'view'
            : null
    if (!kind || kind === 'view') continue
    const name = String(edit.name || '').trim()
    if (!name) continue
    const key = editKey(kind, name)
    const previous = session.humanEdits.get(key)
    const revision = Number.isFinite(Number(edit.revision))
      ? Number(edit.revision)
      : previous
        ? previous.revision + 1
        : 1
    if (previous && previous.revision > revision) continue
    const reported = normalizeMembers(kind === 'object' ? edit.collections : edit.objects)
    const members = mergeMembers(previous?.members, reported)
    session.humanEdits.set(key, {
      kind,
      name,
      revision,
      at: now,
      ...(members.length ? { members } : {}),
    })
    recorded += 1
  }
  if (recorded) session.humanModifiedAt = now
  return recorded
}

/**
 * The known membership of the scene, learned from the add-on's records.
 *
 * The Gateway never invents scene structure: a relation exists only because the
 * add-on reported the object/collection pair it touched. Unknown pairs stay
 * unknown (a collection lock does not silently fence an object nobody reported).
 */
function membership(session: SessionRecord): {
  collectionsOf: Map<string, Set<string>>
  objectsOf: Map<string, Set<string>>
} {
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

function editOverlapsScope(
  edit: HumanEdit,
  scope: ScopeSpec,
  collectionsOf: Map<string, Set<string>>,
  objectsOf: Map<string, Set<string>>,
): boolean {
  if (scope.kind === 'exclusive') return true
  // aspect:/frames: 不按对象名判定（task-8）：世界/渲染/机位/灯组与帧区间都没有可
  // 比对的对象身份，走到底部 prefix 兜底会把无关人类改动误判成 human_modified
  // （'world_backdrop' 命中 aspect:world、'1-10_px' 命中 frames:1-10）。
  if (scope.kind === 'aspect' || scope.kind === 'frames') return false
  const value = String(scope.value || '')
  if (!value) return false
  if (scope.kind === 'object') {
    if (edit.kind === 'object') return edit.name === value
    // 集合改动命中成员对象（双向成员关系由 addon 报的 objects 支撑）。
    return (
      (objectsOf.get(edit.name) || new Set()).has(value) || (edit.members || []).includes(value)
    )
  }
  if (scope.kind === 'collection') {
    if (edit.kind === 'collection') return edit.name === value
    return (
      (collectionsOf.get(edit.name) || new Set()).has(value) || (edit.members || []).includes(value)
    )
  }
  // prefix: object-name prefix only; a collection prefix has no stable mapping here.
  if (edit.kind === 'object') return edit.name.startsWith(value)
  return (edit.members || []).some((member) => member.startsWith(value))
}

/** Edits the requested write scopes would overwrite; empty means no conflict. */
export function conflictingHumanEdits(session: SessionRecord, scopes: ScopeSpec[]): HumanEdit[] {
  if (!session.humanEdits.size) return []
  const { collectionsOf, objectsOf } = membership(session)
  const out = new Map<string, HumanEdit>()
  for (const edit of session.humanEdits.values()) {
    if (scopes.some((scope) => editOverlapsScope(edit, scope, collectionsOf, objectsOf))) {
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
  const { collectionsOf, objectsOf } = membership(session)
  let cleared = 0
  for (const [key, edit] of session.humanEdits) {
    if (scopes.some((scope) => editOverlapsScope(edit, scope, collectionsOf, objectsOf))) {
      session.humanEdits.delete(key)
      cleared += 1
    }
  }
  if (!session.humanEdits.size) session.humanModifiedAt = null
  return cleared
}

/** One lock receipt row, stable key order for callers and tests. */
export function humanLockView(lock: HumanLock): HumanLockView {
  return { kind: lock.kind, name: lock.name, at: lock.at, note: lock.note }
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
 * The human fences a part they are refining; every agent write that could touch
 * it is refused with human_locked until the fence is released. Lock scope kinds
 * are object/collection only: "freeze everything" is pause (human-only), and
 * aspect/frames have no object identity to fence.
 */
export function declareHumanLocks(
  sessions: Map<string, SessionRecord>,
  c: CallerIdentity,
  sessionId: string | undefined,
  scopes: unknown,
  note?: string,
  now = Date.now(),
): SessionResult<{ sessionId: string; locked: HumanLockView[] }> {
  const resolved = writableSession(sessions, c, sessionId)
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
    })
  }
  return { ok: true, sessionId: session.id, locked: listHumanLocks(session) }
}

/** Release the locks named by the scopes; unlisted locks stay. */
export function releaseHumanLocks(
  sessions: Map<string, SessionRecord>,
  c: CallerIdentity,
  sessionId: string | undefined,
  scopes: unknown,
): SessionResult<{ sessionId: string; released: number; locked: HumanLockView[] }> {
  const resolved = writableSession(sessions, c, sessionId)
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

function lockOverlapsScope(
  lock: HumanLock,
  scope: ScopeSpec,
  collectionsOf: Map<string, Set<string>>,
  objectsOf: Map<string, Set<string>>,
): boolean {
  if (scope.kind === 'exclusive') return true
  if (scope.kind === 'aspect' || scope.kind === 'frames') return false
  const value = String(scope.value || '')
  if (!value) return false
  if (scope.kind === 'object') {
    if (lock.kind === 'object') return lock.name === value
    return (objectsOf.get(lock.name) || new Set()).has(value)
  }
  if (scope.kind === 'collection') {
    if (lock.kind === 'collection') return lock.name === value
    return (collectionsOf.get(lock.name) || new Set()).has(value)
  }
  if (lock.kind === 'object') return lock.name.startsWith(value)
  return [...(objectsOf.get(lock.name) || [])].some((name) => name.startsWith(value))
}

/** Locks the requested write scopes would touch; empty means the write may proceed. */
export function conflictingHumanLocks(session: SessionRecord, scopes: ScopeSpec[]): HumanLock[] {
  if (!session.humanLocks.size) return []
  const { collectionsOf, objectsOf } = membership(session)
  const out = new Map<string, HumanLock>()
  for (const lock of session.humanLocks.values()) {
    if (scopes.some((scope) => lockOverlapsScope(lock, scope, collectionsOf, objectsOf))) {
      out.set(editKey(lock.kind, lock.name), lock)
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
}
