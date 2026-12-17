/**
 * Host-agnostic tool contract (`ToolSpec`) and shared invocation/schema helpers.
 *
 * Both the DSH Cordis adapter (`src/tools/index.ts`) and the MCP host adapter
 * (`src/host/mcp-bridge.ts`) project from this single source of truth so tool
 * names, descriptions, parameters, required fields, session gates, and lossless
 * sanitization never drift between hosts.
 */
import type { ObjectValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { asRecord, isRecord } from '../contracts/dynamic.js'
import { sanitizeToolResult } from '../contracts/lossless.js'
import { EXEC_CTX, type CallerInfo } from '../host/exec-context.js'

export type ToolParamType = 'string' | 'integer' | 'number' | 'boolean' | 'json'
export type JsonSchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean'

export interface ToolParamDef {
  type: ToolParamType
  required?: boolean
  description?: string
  /** Optional narrowed JSON Schema union types when `type === 'json'`. */
  jsonTypes?: readonly JsonSchemaType[]
}

export interface SessionControl {
  reload?: (port: number, args: Record<string, unknown>) => Promise<unknown>
  allowShutdown?: boolean
}

export interface ToolRunEnv {
  ctx: unknown
  port: number
  exec?: unknown
  sessionControl?: SessionControl
}

export interface ToolSpec {
  name: string
  effectKey: string
  description: string
  parameters: Record<string, ToolParamDef>
  outputSchema: ObjectValueSchemaSpec
  isConcurrencySafe: boolean
  timeoutMs: number
  run: (args: Record<string, unknown>, env: ToolRunEnv) => Promise<unknown>
}

/** The adapter supplies identity and cancellation, never the model's tool arguments. */
export interface InvokeToolOptions extends ToolRunEnv {
  caller: CallerInfo
  signal?: AbortSignal
  warnOnSanitize?: boolean
}

export const JSON_OBJECT_OR_STRING = ['object', 'string'] as const
export const JSON_ARRAY_OR_STRING = ['array', 'string'] as const
export const JSON_ARRAY_STRING_INT = ['array', 'string', 'integer'] as const
export const JSON_ARRAY_STRING_OBJECT = ['array', 'string', 'object'] as const
export const JSON_BOOL_STRING_ARRAY = ['boolean', 'string', 'array'] as const
export const JSON_ANY = ['object', 'array', 'string', 'number', 'boolean'] as const

/** Project `ToolSpec.parameters` into DSH schemastery parameter specs (strips MCP-only `jsonTypes`). */
export function toDshParameters(
  parameters: Record<string, ToolParamDef>,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {}
  for (const [key, def] of Object.entries(parameters)) {
    const entry: Record<string, unknown> = { type: def.type }
    if (def.required) entry.required = true
    if (def.description) entry.description = def.description
    out[key] = entry
  }
  return out
}

/** Project `ToolSpec.parameters` into a standard JSON Schema `inputSchema` for MCP servers. */
export function toMcpInputSchema(
  parameters: Record<string, ToolParamDef>,
): Record<string, unknown> {
  const properties: Record<string, Record<string, unknown>> = {}
  const required: string[] = []
  for (const [key, def] of Object.entries(parameters)) {
    const prop: Record<string, unknown> =
      def.type === 'json'
        ? { type: def.jsonTypes ? [...def.jsonTypes] : [...JSON_ANY] }
        : { type: def.type }
    if (def.description) prop.description = def.description
    properties[key] = prop
    if (def.required) required.push(key)
  }
  return required.length ? { type: 'object', properties, required } : { type: 'object', properties }
}

/** Execute a `ToolSpec` inside `EXEC_CTX` and pass the result through `sanitizeToolResult`. */
export async function invokeToolSpec(
  spec: ToolSpec,
  args: unknown,
  opts: InvokeToolOptions,
): Promise<unknown> {
  const { caller, signal } = opts
  if (
    !caller ||
    (caller.role !== 'main' && caller.role !== 'subagent') ||
    [caller.hostId, caller.dshSessionId, caller.agentId].some(
      (id) => typeof id !== 'string' || !id.trim(),
    )
  ) {
    throw new TypeError('Host adapter must supply a caller with host, session, agent and role')
  }
  const raw = await EXEC_CTX.run({ signal, caller }, () =>
    spec.run(asRecord(args), {
      ctx: opts.ctx,
      port: opts.port,
      exec: opts.exec,
      sessionControl: opts.sessionControl,
    }),
  )
  return sanitizeToolResult(raw, opts.warnOnSanitize ?? true)
}

/** Merge nested parameter group objects (`framing`, `loop`, etc.) with top-level flat args. */
export function mergeNestedArgs(
  args: Record<string, unknown>,
  ...groupKeys: string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of groupKeys) {
    const group = args[key]
    if (isRecord(group)) {
      for (const [k, v] of Object.entries(group)) {
        if (v !== undefined) out[k] = v
      }
    }
  }
  for (const [k, v] of Object.entries(args)) {
    if (v !== undefined) out[k] = v
  }
  return out
}
