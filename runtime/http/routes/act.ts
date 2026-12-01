import type { IncomingMessage, ServerResponse } from 'node:http'
import { objArg } from './ports.js'
import type { WriteRouteDeps } from './ports.js'
import type { SessionRegistry } from '../../core/sessions/registry.js'

/**
 * /act 的可见面：Python 授权只用注册表的三个方法（Pick 而非全量）——
 * 全量 SessionRegistry 会把闲话/同意/实例簿整棵子树拖进这条路由的类型闭包。
 */
type ActRouteDeps = WriteRouteDeps<{
  act: (code: unknown, timeoutMs?: number, file?: unknown, scope?: unknown) => Promise<unknown>
}> & {
  sessionRegistry?: Pick<SessionRegistry, 'beginPy' | 'getSession' | 'endPy'> | null
}
import { errorMessage, errorField } from '../../foundation/json.js'
import { currentCaller } from '../caller.js'
import { gateResponse } from '../session-gate.js'
import { parseScopeTokens, scopeCoversObject } from '../../core/sessions/scopes.js'
import type { ScopeSpec } from '../../core/sessions/scopes.js'
import { formatScopeViolation } from '../../core/sessions/scope-receipt.js'
import type { AvailabilityFailure } from '../../core/availability.js'
import { callerMatchesHolder } from '../../core/sessions/types.js'
import type { CallerIdentity, SessionRecord } from '../../core/sessions/types.js'
// HTTP 路由 /act：Python 执行
/**
 * The scopes this call declares. The owner path used to pass null to the engine, so
 * an owner declaring aspect:lights was treated as exclusive and the audit never ran.
 * "No declared scope" stays null (exclusive); "declared but not passed" is gone.
 */
export function declaredWriteScopes(payload: Record<string, unknown>): ScopeSpec[] {
  return parseScopeTokens(payload.write_scope ?? payload.write_scopes ?? payload.scope).scopes
}

/** The registry surface the post-write object re-check needs (exported for tests). */
export interface PyScopeDeps {
  sessionRegistry?: { getSession(sessionId: string): SessionRecord | null } | null
}

/** Changed objects that fall outside the grant that authorized this Python call. */
export function pyScopeViolations(
  E: PyScopeDeps,
  grant: { sessionId: string; grantId: string } | null,
  out: Record<string, unknown>,
): string[] {
  if (!grant) return []
  const session = E.sessionRegistry ? E.sessionRegistry.getSession(grant.sessionId) : null
  if (!session) return []
  const record = session.grants.get(grant.grantId)
  if (!record) return []
  const names = Array.isArray(out.changedObjects) ? out.changedObjects.map(String) : []
  // issue #34: aspect scopes own their object types (LIGHT / CAMERA); without the
  // type an aspect grant could never cover the light objects it is meant to build.
  const rawTypes =
    out.changedObjectTypes && typeof out.changedObjectTypes === 'object'
      ? (out.changedObjectTypes as Record<string, unknown>)
      : {}
  const rawCols =
    out.changedObjectCollections && typeof out.changedObjectCollections === 'object'
      ? (out.changedObjectCollections as Record<string, unknown>)
      : {}
  // cross-holder: an aspect claims objects by TYPE, but another holder may claim the same name
  // through prefix/collection/object. Grant-time overlap cannot see object names, so
  // the collision is enforced here, where both the real names and every grant exist.
  const otherGrants = [...session.grants.values()].filter(
    (g) => g.id !== grant.grantId && !callerMatchesHolder(g.holder, record.holder),
  )
  const claimedByOther = (name: string, cols: string[], type?: string): boolean =>
    otherGrants.some((g) =>
      g.scopes.some(
        (scope) => scope.kind !== 'aspect' && scopeCoversObject(scope, name, cols, type),
      ),
    )
  const violations: string[] = []
  for (const name of names) {
    const cols = Array.isArray(rawCols[name]) ? (rawCols[name] as unknown[]).map(String) : []
    const type =
      rawTypes[name] === undefined || rawTypes[name] === null ? undefined : String(rawTypes[name])
    const byAspect = record.scopes.some(
      (scope) => scope.kind === 'aspect' && scopeCoversObject(scope, name, cols, type),
    )
    const byObjectScope = record.scopes.some(
      (scope) => scope.kind !== 'aspect' && scopeCoversObject(scope, name, cols, type),
    )
    if (!byAspect && !byObjectScope) {
      violations.push(name)
    } else if (byAspect && !byObjectScope && claimedByOther(name, cols, type)) {
      violations.push(name)
    }
  }
  return violations
}
/** /act receipt body: one place for the 反馈 1/4 fields. */
function actResponseBody(
  o: Record<string, unknown>,
  scopeViolations: string[],
  fallbackMs: number,
): Record<string, unknown> {
  const datablockViolations = Array.isArray(o.datablockViolations)
    ? o.datablockViolations.map(String)
    : []
  const datablockChanges = Array.isArray(o.datablockChanges) ? o.datablockChanges.map(String) : []
  return {
    ok: o.ok !== false && scopeViolations.length === 0 && datablockViolations.length === 0,
    ms: o.ms != null ? o.ms : fallbackMs,
    mainThreadMs: o.mainThreadMs != null ? o.mainThreadMs : null,
    executed: !!o.executed,
    stdout: String(o.stdout || ''),
    stderr: String(o.stderr || ''),
    error: o.error || null,
    traceback: o.traceback || null,
    file: o.file || null,
    marker_missing: !!o.marker_missing,
    sceneEpoch: o.sceneEpoch || null,
    scene_before: o.sceneBefore || null,
    scene_after: o.sceneAfter || null,
    artifacts: Array.isArray(o.artifacts) ? o.artifacts : [],
    changed_objects_mine: Array.isArray(o.changedObjectsMine) ? o.changedObjectsMine : [],
    changed_objects_other: Array.isArray(o.changedObjectsOther) ? o.changedObjectsOther : [],
    errorKind: o.errorKind || (o.error ? 'execution' : null),
    // 反馈 4: one receipt for 'did it change': content delta + counts.
    changed: typeof o.changed === 'boolean' ? o.changed : null,
    faces_before: o.facesBefore ?? null,
    faces_after: o.facesAfter ?? null,
    faces_delta: o.facesDelta ?? null,
    verts_delta: o.vertsDelta ?? null,
    objects_delta: o.objectsDelta ?? null,
    changed_objects: Array.isArray(o.changedObjects) ? o.changedObjects : [],
    changed_object_collections:
      o.changedObjectCollections && typeof o.changedObjectCollections === 'object'
        ? o.changedObjectCollections
        : {},
    materials_changed: Array.isArray(o.materialsChanged) ? o.materialsChanged : [],
    edit_mode: Array.isArray(o.editMode) ? o.editMode : [],
    warnings: Array.isArray(o.warnings) ? o.warnings : [],
    no_scene_change: o.noSceneChange === true,
    has_ops: o.hasOps === true,
    file_ops: o.fileOps === true,
    // 反馈 1: outside the grant = visible refusal, not a silent write.
    scope_violations: scopeViolations,
    // issue #34: the datablock part is named by exact path (lights:Sun / materials:M_A).
    datablock_changes: datablockChanges,
    datablock_changes_truncated: o.datablockChangesTruncated === true,
    datablock_violations: datablockViolations,
    material_audit: 'partial',
    changed_object_types:
      o.changedObjectTypes && typeof o.changedObjectTypes === 'object' ? o.changedObjectTypes : {},
    rolled_back: Array.isArray(o.rolledBack) ? o.rolledBack : [],
    unrolled: Array.isArray(o.unrolled) ? o.unrolled : [],
    purged_meshes: Array.isArray(o.purgedMeshes) ? o.purgedMeshes : [],
    purged_materials: Array.isArray(o.purgedMaterials) ? o.purgedMaterials : [],
    rollback_complete: o.rollbackComplete !== false,
    ...(scopeViolations.length || datablockViolations.length
      ? {
          error: formatScopeViolation({
            objects: scopeViolations,
            datablocks: datablockViolations,
            rolledBack: o.rolledBack,
            purgedMeshes: o.purgedMeshes,
            unrolled: o.unrolled,
          }),
          errorKind: 'scope_violation',
        }
      : {}),
  }
}

type PyGrant = { sessionId: string; grantId: string; scopes: unknown }

/** Begin the Python lock and capture the covering grant's scopes. */
async function acquirePyGrant(
  registry: NonNullable<ActRouteDeps['sessionRegistry']>,
  caller: CallerIdentity,
  payload: Record<string, unknown>,
): Promise<{ held: boolean; grant: PyGrant | null; failure: AvailabilityFailure | null }> {
  const begin = await registry.beginPy(
    caller,
    payload.sessionId === undefined ? undefined : String(payload.sessionId),
    Number(payload.waitMs) || 0,
    payload.write_scope ?? payload.write_scopes ?? payload.scope,
  )
  if (!begin.ok) return { held: false, grant: null, failure: begin }
  if (begin.mode !== 'grant' || !begin.grantId) return { held: true, grant: null, failure: null }
  const grant = registry.getSession(begin.sessionId)?.grants.get(begin.grantId)
  return {
    held: true,
    grant: {
      sessionId: begin.sessionId,
      grantId: begin.grantId,
      scopes: grant ? grant.scopes : null,
    },
    failure: null,
  }
}
export function createActRoutes(E: ActRouteDeps) {
  const { engine, json, writeGate, pushRtt, readBody, stats } = E
  return {
    async act(req: IncomingMessage, res: ServerResponse, _url: URL, _p: string): Promise<void> {
      const raw = await readBody(req)
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(raw)
      } catch (e) {
        payload = { code: raw }
      }
      // C-4: py 的授权与排队必须**一次**在 beginPy 里完成（它带 waitForPyLock）。
      // 若先过 writeGate，evaluateWriteGate 会在等待之前就回 py_busy（或被
      // scope 检查抢先回 scope_required），wait_ms 永远失效（实测 6–12 ms 返回）。
      // 没有调用方身份的老客户端仍走写门的 legacy 路径。
      const isPy = payload.py === true
      const caller = isPy ? currentCaller() : null
      const gate = writeGate('/act', payload)
      if (gate) {
        json(res, 409, gate)
        return
      }
      const declaredScopes = declaredWriteScopes(payload)
      const registry = caller ? E.sessionRegistry : null
      let pyHeld = false
      // 反馈 1: a grant-holder runs Python under its declared scope; the objects
      // it actually changed are compared with that grant after execution.
      let pyGrant: PyGrant | null = null
      if (caller && registry) {
        const acquired = await acquirePyGrant(registry, caller, payload)
        if (acquired.failure) {
          json(res, 409, gateResponse(acquired.failure))
          return
        }
        pyHeld = acquired.held
        pyGrant = acquired.grant
      }
      const t0 = Date.now()
      try {
        const out = objArg(
          await engine.act(
            payload.code || '',
            Number(payload.timeoutMs) || 120000,
            payload.file || null,
            // A grant holder is fenced by its declared scopes; the owner is fenced by
            // its own declaration too (only a truly empty declaration means exclusive).
            declaredScopes.length ? declaredScopes : pyGrant ? pyGrant.scopes : null,
          ),
        )
        stats.acts++
        stats.lastActMs = Date.now() - t0
        pushRtt('act', stats.lastActMs)
        stats.lastError = null
        const o = out || {}
        const attempted = Array.isArray(o.scopeViolations) ? o.scopeViolations.map(String) : []
        const scopeViolations = [...new Set([...attempted, ...pyScopeViolations(E, pyGrant, o)])]
        json(res, 200, actResponseBody(o, scopeViolations, Date.now() - t0))
      } catch (e) {
        stats.acts++
        stats.lastError = errorMessage(e)
        json(res, 200, {
          ok: false,
          ms: Date.now() - t0,
          error: stats.lastError,
          errorKind: errorField(e, 'kind') || null,
          diagnosis: errorField(e, 'diagnosis') || null,
        })
      } finally {
        if (pyHeld && caller && registry) {
          registry.endPy(
            caller,
            payload.sessionId === undefined ? undefined : String(payload.sessionId),
          )
        }
      }
      return
    },
  }
}
