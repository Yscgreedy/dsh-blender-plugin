// Post-write audit for blender_py: which datablock changes a declared aspect covers.
//
// 分工：Python 侧（act wrapper）只**采集**"哪些 datablock 路径变了"（lights:Sun /
// materials:M_Metal / scene.render …），是否越界的判定留在这里 —— 纯函数、可单测。
// 归属表只有 scopes.ts 的 ASPECTS 一份：本模块与互斥判定（parseScope 的白名单）读同一张表，
// Python 侧拿到的是由它派生的 _dsh_aspect_table，不另写一份 membership。
import { aspectSpec } from './scopes.js'
import type { ScopeSpec } from './scopes.js'

/**
 * Datablock path → kind. Collection-like paths carry the datablock name after the
 * first colon ("lights:Sun" → "lights"); singleton scene paths are their own kind
 * ("scene.render" → "scene.render").
 */
export function datablockPathKind(path: unknown): string {
  const text = String(path === undefined || path === null ? '' : path)
  const at = text.indexOf(':')
  return at > 0 ? text.slice(0, at) : text
}

export interface DatablockViolation {
  /** Exact path, e.g. "materials:M_Metal" — the precise reason the receipt shows. */
  path: string
  kind: string
}

export interface AspectAudit {
  /** Deduped datablock paths the python call changed (informational even without aspects). */
  changed: string[]
  /** Aspect names declared by the write that are in the table. */
  declared: string[]
  /** Datablock kinds those aspects own (union). */
  coveredKinds: string[]
  /** Changed paths outside every declared aspect. Empty when no aspect is declared. */
  violations: DatablockViolation[]
}

/**
 * Decide the datablock-level part of a blender_py write.
 *
 * - No aspect declared: the audit is informational only. Object/collection/prefix
 *   writes keep their old behavior (a modeler may still create a material).
 * - At least one aspect declared: any changed datablock outside the union of those
 *   aspects is a violation, named by its exact path. Unknown aspect values never
 *   grant coverage.
 */
export function auditAspectDatablocks(changed: unknown, scopes: readonly ScopeSpec[]): AspectAudit {
  const paths: string[] = []
  const seen = new Set<string>()
  for (const raw of Array.isArray(changed) ? changed : []) {
    const path = String(raw === undefined || raw === null ? '' : raw).trim()
    if (!path || seen.has(path)) continue
    seen.add(path)
    paths.push(path)
  }
  const declared: string[] = []
  const covered = new Set<string>()
  for (const scope of scopes) {
    if (!scope || scope.kind !== 'aspect') continue
    const spec = aspectSpec(scope.value)
    if (!spec) continue
    if (declared.indexOf(spec.name) < 0) declared.push(spec.name)
    for (const id of spec.datablocks) covered.add(id)
  }
  const violations =
    declared.length === 0
      ? []
      : paths
          .filter((path) => !covered.has(datablockPathKind(path)))
          .map((path) => ({ path, kind: datablockPathKind(path) }))
  return { changed: paths, declared, coveredKinds: [...covered].sort(), violations }
}
