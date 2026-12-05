/** Single ordered registry of all 7 host-agnostic model ToolSpecs. */
import { INSPECT_SPEC } from './inspect/index.js'
import { JOB_SPEC } from './job/index.js'
import { OP_SPEC } from './op/index.js'
import { PY_SPEC } from './py/index.js'
import { SEE_SPEC } from './see/index.js'
import { SESSION_SPEC } from './session/index.js'
import type { ToolSpec } from './spec.js'
import { TX_SPEC } from './tx/index.js'

/** Ordered 7-tool surface (session -> tx -> op -> py -> see -> job -> inspect). */
export const ALL_TOOL_SPECS: readonly ToolSpec[] = [
  SESSION_SPEC,
  TX_SPEC,
  OP_SPEC,
  PY_SPEC,
  SEE_SPEC,
  JOB_SPEC,
  INSPECT_SPEC,
]

export function findToolSpec(name: string): ToolSpec | undefined {
  return ALL_TOOL_SPECS.find((spec) => spec.name === name)
}
