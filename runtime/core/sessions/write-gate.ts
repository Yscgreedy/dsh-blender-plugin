import type { CallerIdentity, GrantRecord, SessionRecord, SessionResult } from './types.js'
import { callerKey, callerMatchesHolder, fail } from './types.js'
import { parseScopes, scopesCover } from './scopes.js'
import { conflictingHumanEdits, conflictingHumanLocks } from './human-edits.js'
import type { ScopeSpec } from './scopes.js'

/** "object:Cube, collection:COL_A" — the names a refusal has to carry (#27). */
function describeScopes(items: { kind: string; name: string }[]): string {
  return items.map((item) => item.kind + ':' + item.name).join(', ')
}

/**
 * The human lock fence (#27), answered before the human_modified hint.
 *
 * A lock is a declaration the human made on purpose ("I am refining this"), so it
 * refuses instead of asking for a re-read, and it names every locked identity the
 * requested scope could touch. Lock state is session state; the matching rules
 * live in human-edits.ts next to the membership map they share with human_modified.
 */
function lockFailure(
  session: SessionRecord,
  writes: ScopeSpec[],
): SessionResult<{ effective: ScopeSpec[] }> | null {
  const locks = conflictingHumanLocks(session, writes)
  if (!locks.length) return null
  return fail(
    'human_locked',
    'session',
    'the human locked these objects for their own edits: ' + describeScopes(locks),
    'write a part that is not locked, or ask the human to release it and call ' +
      'blender_session action=unlock scopes=[…] before retrying',
    {
      sessionId: session.id,
      locked: locks.map((lock) => ({ kind: lock.kind, name: lock.name })),
      requested: writes,
    },
  )
}

/** State checks shared by every agent write: ownership, pause, python lock, scope syntax. */
export function evaluateWriteGate(
  session: SessionRecord,
  c: CallerIdentity,
  scopes: unknown,
  opts: { py?: boolean; scopeDeclared?: boolean },
): SessionResult<{ effective: ScopeSpec[] }> {
  if (session.paused) {
    return fail(
      'human_paused',
      'session',
      'the human paused agent writes in Blender',
      'wait for the human to resume writes in the DSH Blender Bridge panel',
      { sessionId: session.id, pausedAt: session.pausedAt },
    )
  }
  const writes = parseScopes(scopes)
  const locked = lockFailure(session, writes)
  if (locked) return locked
  // aspect:/frames: 是静态 op 的声明式写作用域。Python 没有静态 scope：放行一次
  // 声明它们的 py 调用，就等于"门开、回执全量 scope_violation"（/act 的写后对象
  // 校验认不出这两个 kind）。所以这里直接 fail-closed，让调用方改声明。
  if (opts.py) {
    const offending = writes.filter((s) => s.kind === 'aspect' || s.kind === 'frames')
    if (offending.length) {
      return fail(
        'invalid_params',
        'session',
        'a Python write cannot be authorized by aspect/frames scopes',
        'declare write_scope=object/collection/prefix (matching a grant) for a Python write; ' +
          'aspect/frames only describe static-op write surfaces (lighting/camera, frame ranges)',
        { sessionId: session.id, py: true, requested: writes, offending },
      )
    }
  }
  const humanEdits = conflictingHumanEdits(session, writes)
  if (humanEdits.length) {
    return fail(
      'human_modified',
      'session',
      'the human changed objects covered by this write scope: ' + describeScopes(humanEdits),
      're-read the changed objects, then call blender_session mark_read with the same scope before writing',
      {
        sessionId: session.id,
        humanModifiedAt: session.humanModifiedAt,
        changed: humanEdits.map((edit) => ({
          kind: edit.kind,
          name: edit.name,
          revision: edit.revision,
        })),
      },
    )
  }
  if (opts.py && session.activePy && callerKey(session.activePy.caller) !== callerKey(c)) {
    return fail(
      'py_busy',
      'session',
      'another agent is running Python',
      'retry after the active Python call finishes',
      {
        holder: session.activePy.caller,
        startedAt: session.activePy.startedAt,
        retryAfterMs: 250,
      },
    )
  }
  // 反馈 1: a subagent with collection:_probe_x must be able to run Python there.
  // Python has no static scope, so the declared scope is the contract; the act
  // receipt reports the objects it actually changed and the Gateway flags any
  // write outside the declaration (scope_violation).
  return { ok: true, effective: writes.length ? writes : [{ kind: 'exclusive' }] }
}

/**
 * The owner/granter is never blocked by its own grants.
 *
 * Field retest: issuing `collection:_probe_grant` to a subagent then writing that
 * same collection as the owner returned scope_conflict — the granter locked itself
 * out. A grant authorizes its holder; it does not fence the owner. Scope conflicts
 * remain meaningful between two non-owner agents (grant issuance still refuses
 * overlapping holders), but the main agent always writes.
 */
export function authorizeMainWrite(
  _session: SessionRecord,
  _c: CallerIdentity,
  _effective: ScopeSpec[],
): SessionResult<{ mode: 'main' }> {
  return { ok: true, mode: 'main' }
}

export function coveringGrant(
  session: SessionRecord,
  c: CallerIdentity,
  effective: ScopeSpec[],
): GrantRecord | null {
  for (const g of session.grants.values()) {
    if (!callerMatchesHolder(g.holder, c)) continue
    if (scopesCover(g.scopes, effective)) return g
  }
  return null
}
