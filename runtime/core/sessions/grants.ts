import { claimFreeSession } from './attach.js'
import type { CallerIdentity, SessionRecord, SessionResult } from './types.js'
import { callerMatchesHolder, fail, grantView, isMain } from './types.js'
import { ASPECT_NAMES, SCOPE_KINDS, anyOverlap, parseScopeTokens } from './scopes.js'
import type { ScopeSpec } from './scopes.js'

/** Parse grant scopes fail-closed: the whole request is refused if any token is bad. */
function parseGrantScopes(scopes: unknown): ScopeSpec[] | ReturnType<typeof fail> {
  const tokens = parseScopeTokens(scopes)
  if (tokens.invalid.length) {
    return fail(
      'invalid_params',
      'session',
      'unknown or malformed grant scope: ' + tokens.invalid.join(', '),
      'use exclusive | collection:NAME | prefix:PREFIX | object:NAME | ' +
        ASPECT_NAMES.map((name) => 'aspect:' + name).join(' | ') +
        ' | frames:START-END (exact spelling; a typo is refused)',
      {
        invalid: tokens.invalid,
        requested: tokens.scopes,
        valid_kinds: [...SCOPE_KINDS],
        valid_aspects: [...ASPECT_NAMES],
      },
    )
  }
  if (!tokens.scopes.length) {
    return fail(
      'invalid_params',
      'session',
      'grant requires at least one scope',
      'pass scopes such as exclusive, collection:COL_Lights or aspect:lights',
      {},
    )
  }
  return tokens.scopes
}

/** Validate one grant request against the owning session and live grants. */
export function resolveGrantContext(
  session: SessionRecord,
  c: CallerIdentity,
  scopes: unknown,
  target?: CallerIdentity,
  force = false,
): SessionResult<{ parsed: ScopeSpec[]; holder: CallerIdentity }> {
  if (!isMain(session, c)) {
    // C-2: owner TTL 到期会把 owner 清空，isMain 随之变 false —— 原主控连授予权都
    // 没了，而回执只说"只有 owner claim 记的 main 能授权"，可现场根本没有 owner。
    // 无主会话由 main 先认领，与 authorizeWrite 的既有规则一致（同一 caller 家族）。
    if (!session.owner && c.role === 'main') claimFreeSession(session, c)
    if (!isMain(session, c)) {
      const expired = !session.owner
      return fail(
        'scope_forbidden',
        'session',
        expired
          ? 'the owner record expired (no owner right now), so no caller is the main agent'
          : 'only the main agent recorded at owner claim may grant scopes',
        expired
          ? 're-claim the session first: action=attach (or action=release force=true then attach), then retry grant'
          : 'ask the main agent to grant the scope',
        { sessionId: session.id, owner: session.owner, owner_expired: expired },
      )
    }
  }
  // A grant is the authorization itself: an unparseable token must refuse the whole
  // request. Dropping it would grant "nothing" (or, worse, look like a narrower
  // grant while the holder later writes something else).
  const parsed = parseGrantScopes(scopes)
  if ('ok' in parsed) return parsed
  const holder = grantHolder(c, target)
  if (!holder.agentId) {
    return fail(
      'invalid_params',
      'session',
      'grant target must name an agentId',
      'pass target agentId',
      {},
    )
  }
  // 反馈 1: DSH gives a subagent its own dshSessionId, so the old equality check
  // made every grant to a subagent impossible ("grant 不穿透"). A subagent whose
  // parent is the granting agent (same host) is inside the same ownership family;
  // an unrelated DSH session still cannot receive a grant.
  const sameSession = holder.dshSessionId === String(c.dshSessionId)
  const family =
    String(holder.hostId || '') === String(c.hostId || '') &&
    !!holder.parentAgentId &&
    holder.parentAgentId === String(c.agentId || '')
  if (!sameSession && !family) {
    return fail(
      'scope_forbidden',
      'session',
      'a grant cannot cross DSH sessions',
      'grant only to your own agents (same DSH session, or a subagent whose parentAgentId is you)',
      {
        holder: { dshSessionId: holder.dshSessionId, parentAgentId: holder.parentAgentId || null },
        caller: { dshSessionId: c.dshSessionId, agentId: c.agentId },
      },
    )
  }
  const conflict = force ? null : grantConflict(session, holder, parsed)
  if (conflict) return conflict
  return { ok: true, parsed, holder }
}

function grantHolder(c: CallerIdentity, target?: CallerIdentity): CallerIdentity {
  if (!target) return { ...c }
  const agentId = String(target.agentId || '')
  // When the host does not send a parent header, a grant issued by the main agent
  // to another agent id is by construction a grant to its subagent. Recording that
  // relationship makes the receipt readable (field retest asked for it) and keeps
  // the holder identity stable even when the child's dshSessionId differs.
  const parent =
    String(target.parentAgentId || '') ||
    (agentId && agentId !== String(c.agentId || '') ? String(c.agentId || '') : '')
  return {
    hostId: String(target.hostId || c.hostId),
    dshSessionId: String(target.dshSessionId || c.dshSessionId),
    agentId,
    parentAgentId: parent,
    role: 'subagent',
  }
}

function grantConflict(
  session: SessionRecord,
  holder: CallerIdentity,
  parsed: ScopeSpec[],
): SessionResult<{ parsed: ScopeSpec[]; holder: CallerIdentity }> | null {
  for (const existing of session.grants.values()) {
    if (callerMatchesHolder(existing.holder, holder)) continue
    if (!anyOverlap(existing.scopes, parsed)) continue
    return fail(
      'scope_conflict',
      'session',
      'the scope overlaps a live grant held by another agent',
      'wait for the holder to release it, or grant a non-overlapping scope',
      { grant: grantView(existing), requested: parsed },
    )
  }
  return null
}
