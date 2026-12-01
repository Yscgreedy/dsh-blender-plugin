// The single scope_violation receipt text.
//
// Two layers used to build this sentence independently: engine actOutcome (the
// returned failure reason) and the /act route (the HTTP error field). Keeping one
// formatter means a new scope kind or datablock class only changes this file.

/** String names from an unknown array, dropping empties. */
function names(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => String(item === undefined || item === null ? '' : item))
    .filter(Boolean)
}

export interface ScopeViolationParts {
  /** Changed object names outside the declared scope. */
  objects?: unknown
  /** Changed datablock paths outside the declared aspects (lights:Sun / scene.render). */
  datablocks?: unknown
  rolledBack?: unknown
  purgedMeshes?: unknown
  unrolled?: unknown
}

/**
 * The scope_violation sentence, or null when nothing is out of scope.
 *
 * Objects come first, then the exact datablock paths, then what the guard already
 * rolled back. "unrolled" means an existing object was modified and cannot be
 * restored automatically — the sentence says how to clean up.
 */
export function formatScopeViolation(parts: ScopeViolationParts): string | null {
  const objects = names(parts.objects)
  const datablocks = names(parts.datablocks)
  if (!objects.length && !datablocks.length) return null
  const head: string[] = []
  if (objects.length) {
    head.push(
      String(objects.length) +
        ' 个改动对象不在本次 grant 声明的写作用域内：' +
        objects.slice(0, 8).join(', '),
    )
  }
  if (datablocks.length) head.push('datablock 越界: ' + datablocks.slice(0, 8).join(', '))
  const tail: string[] = []
  const rolledBack = names(parts.rolledBack)
  if (rolledBack.length) tail.push('已回滚新建对象: ' + rolledBack.slice(0, 8).join(', '))
  const purgedMeshes = names(parts.purgedMeshes)
  if (purgedMeshes.length) tail.push('已清 datablock: ' + purgedMeshes.slice(0, 8).join(', '))
  const unrolled = names(parts.unrolled)
  if (unrolled.length) {
    tail.push(
      '未回滚（已存在对象被改）: ' +
        unrolled.slice(0, 8).join(', ') +
        ' → 用 session txn restore 或手工清理',
    )
  }
  return 'scope_violation: ' + [...head, ...tail].join('；')
}
