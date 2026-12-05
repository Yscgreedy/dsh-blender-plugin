/** Single ordered registry of all 6 host-agnostic model ToolSpecs. */
import { INSPECT_SPEC } from './inspect/index.js'
import { OP_SPEC } from './op/index.js'
import { PY_SPEC } from './py/index.js'
import { RUN_SPEC } from './run/index.js'
import { SEE_SPEC } from './see/index.js'
import { SESSION_SPEC } from './session/index.js'
import type { ToolSpec } from './spec.js'

/** Ordered identically to the v2.6.2 registration contract (session -> op -> py -> see -> run -> inspect). */
export const ALL_TOOL_SPECS: readonly ToolSpec[] = [
  SESSION_SPEC,
  OP_SPEC,
  PY_SPEC,
  SEE_SPEC,
  RUN_SPEC,
  INSPECT_SPEC,
]

export function findToolSpec(name: string): ToolSpec | undefined {
  return ALL_TOOL_SPECS.find((spec) => spec.name === name)
}
