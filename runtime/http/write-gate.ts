// The only write decision an HTTP route makes.
//
// Before: every route spelled `shouldGateWrite(path, payload) ? leaseGate(payload) : null`,
// and answering "does this request touch the live scene?" needed two modules (write-skip for the
// read-only table and skip rules, lease for the session/lease gate). Changing the answer meant
// editing every route. Now one function answers it and the routes import nothing but this module:
// `const gate = writeGate('/plan', payload)`.
//
// Order matters and is the old behaviour, unchanged: skip rules first (they are the exception),
// then the read-only op table, then the session gate, then the lease gate.

import { leaseGate } from './lease.js'
import { shouldGateWrite } from './write-skip.js'
import type { WriteAuthoritySource } from './session-gate.js'

/** True when the request must pass the write gate: not a read-only op, not a skip rule. */
export function isWriteRequest(path: string, payload?: Record<string, unknown> | null): boolean {
  return shouldGateWrite(path, (payload || {}) as Record<string, unknown>)
}

/**
 * The single write-authorization entry for a route.
 *
 * path 是路由路径（`/plan`、`/act`、`/job`…），payload 是路由体（sessionId / write_scope /
 * holder / py / isolated）。registry 缺省时，带身份的写一律 fail-closed。
 * 返回 null = 放行，否则是路由原样回给调用方的 409 body。
 */
export function writeGate(
  path: string,
  payload?: Record<string, unknown> | null,
  registry?: WriteAuthoritySource | null,
): Record<string, unknown> | null {
  if (!isWriteRequest(path, payload)) return null
  return leaseGate(payload, registry)
}
