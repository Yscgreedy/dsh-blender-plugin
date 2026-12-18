/**
 * Strong typed `output.schema` definitions for all 7 model-facing tools.
 *
 * Uses `@deepseek-ai/dsh-tools` `ObjectValueSchemaSpec` so `renderToolsSdk()`
 * projects accurate `ToolOutputMap` TypeScript types instead of `unknown` (`ANY_SCHEMA`),
 * while tolerating `null` on runtime nullable fields (`validateJsonSchemaValue`).
 */
import type {
  ObjectValueSchemaSpec,
  ParameterSchemaSpec,
  ValueSchemaSpec,
} from '@deepseek-ai/dsh-tools'

const NULL_SCHEMA: ValueSchemaSpec = { type: 'null' }
const OPEN_OBJECT: ObjectValueSchemaSpec = { type: 'object', additionalProperties: true }
const OPEN_ARRAY: ValueSchemaSpec = { type: 'array' }

function nullable(schema: ValueSchemaSpec): ValueSchemaSpec {
  return { oneOf: [schema, NULL_SCHEMA] }
}

const NULLABLE_STRING = nullable({ type: 'string' })
const NULLABLE_NUMBER = nullable({ type: 'number' })
const NULLABLE_BOOLEAN = nullable({ type: 'boolean' })
const NULLABLE_OBJECT = nullable(OPEN_OBJECT)

const ERROR_OBJECT_SCHEMA: ObjectValueSchemaSpec = {
  type: 'object',
  additionalProperties: true,
  properties: {
    code: NULLABLE_STRING,
    message: NULLABLE_STRING,
    next_action: NULLABLE_STRING,
    detail: NULLABLE_STRING,
  },
}

const ERROR_SCHEMA: ValueSchemaSpec = {
  oneOf: [ERROR_OBJECT_SCHEMA, { type: 'string' }, NULL_SCHEMA],
}

const VERDICT_SCHEMA: ValueSchemaSpec = NULLABLE_STRING

function receiptEnvelopeSchema(extraProperties: ParameterSchemaSpec): ValueSchemaSpec {
  return nullable({
    type: 'object',
    additionalProperties: true,
    properties: {
      contract: NULLABLE_STRING,
      verdict: VERDICT_SCHEMA,
      ok: NULLABLE_BOOLEAN,
      summary: NULLABLE_STRING,
      data: NULLABLE_OBJECT,
      warnings: nullable(OPEN_ARRAY),
      evidence: NULLABLE_OBJECT,
      error: ERROR_SCHEMA,
      ...extraProperties,
    },
  })
}

function toolOutputSchema(
  envelopeProperties: ParameterSchemaSpec,
  topProperties: ParameterSchemaSpec = {},
): ObjectValueSchemaSpec {
  return {
    type: 'object',
    additionalProperties: true,
    properties: {
      text: NULLABLE_STRING,
      envelope: receiptEnvelopeSchema(envelopeProperties),
      ...topProperties,
    },
  }
}

export const SESSION_OUTPUT_SCHEMA = toolOutputSchema(
  {
    session_id: NULLABLE_STRING,
    instance_id: NULLABLE_STRING,
    target: NULLABLE_STRING,
    state: NULLABLE_STRING,
    sessions: OPEN_ARRAY,
    grants: OPEN_ARRAY,
    locks: OPEN_ARRAY,
    digest: NULLABLE_STRING,
  },
  {
    evidence: NULLABLE_OBJECT,
    addon: NULLABLE_OBJECT,
    report: NULLABLE_OBJECT,
  },
)

export const TX_OUTPUT_SCHEMA = toolOutputSchema({
  op: NULLABLE_STRING,
  target: NULLABLE_STRING,
  label: NULLABLE_STRING,
  checkpoints: OPEN_ARRAY,
  marks: OPEN_ARRAY,
  digest: NULLABLE_STRING,
})

export const OP_OUTPUT_SCHEMA = toolOutputSchema(
  {
    action: NULLABLE_STRING,
    op: NULLABLE_STRING,
    job_id: NULLABLE_STRING,
    result: NULLABLE_OBJECT,
    families: OPEN_ARRAY,
  },
  {
    image: NULLABLE_OBJECT,
    images: OPEN_ARRAY,
    evidence: NULLABLE_OBJECT,
    catalog: NULLABLE_OBJECT,
  },
)

export const PY_OUTPUT_SCHEMA = toolOutputSchema(
  {
    target: NULLABLE_STRING,
    outcome: NULLABLE_STRING,
    request_id: NULLABLE_STRING,
    checkpoint: NULLABLE_STRING,
    stdout: NULLABLE_STRING,
    stderr: NULLABLE_STRING,
    digest: NULLABLE_STRING,
    digest_before: NULLABLE_STRING,
    digest_after: NULLABLE_STRING,
  },
  {
    image: NULLABLE_OBJECT,
    images: OPEN_ARRAY,
    evidence: NULLABLE_OBJECT,
  },
)

export const SEE_OUTPUT_SCHEMA = toolOutputSchema(
  {
    target: NULLABLE_STRING,
    mode: NULLABLE_STRING,
    viewpoint: NULLABLE_STRING,
    width: NULLABLE_NUMBER,
    height: NULLABLE_NUMBER,
    px_per_mm: NULLABLE_NUMBER,
    frames: OPEN_ARRAY,
  },
  {
    image: NULLABLE_OBJECT,
    images: OPEN_ARRAY,
    evidence: NULLABLE_OBJECT,
    // #17 PR2/3：单图预算块、分辨率不足告警、只读检视预设报告与告警（capture 顶层字段）。
    budget: NULLABLE_OBJECT,
    resolution_warning: NULLABLE_OBJECT,
    preset: NULLABLE_OBJECT,
    preset_warning: NULLABLE_OBJECT,
  },
)

export const JOB_OUTPUT_SCHEMA = toolOutputSchema({
  op: NULLABLE_STRING,
  action: NULLABLE_STRING,
  job_id: NULLABLE_STRING,
  jobId: NULLABLE_STRING,
  kind: NULLABLE_STRING,
  state: NULLABLE_STRING,
  status: NULLABLE_STRING,
  slot: NULLABLE_STRING,
  priority: NULLABLE_NUMBER,
  queued_ahead: NULLABLE_NUMBER,
  observed_outputs: { type: 'array', items: { type: 'string' } },
  next: OPEN_ARRAY,
  provenance: NULLABLE_OBJECT,
  jobs: OPEN_ARRAY,
  outputs: OPEN_ARRAY,
  channels: NULLABLE_OBJECT,
  // issue #15：render pass 回执（manifest 目录：verdict/passes/evidence/repro）。像素数组不在这里。
  passes: NULLABLE_OBJECT,
  // #35：作业车道（interactive|heavy），有就透出。
  lane: NULLABLE_STRING,
})

export const INSPECT_OUTPUT_SCHEMA = toolOutputSchema(
  {
    op: NULLABLE_STRING,
    command: NULLABLE_STRING,
    topic: NULLABLE_STRING,
    commands: OPEN_ARRAY,
    topics: { type: 'array', items: { type: 'string' } },
    result: NULLABLE_OBJECT,
  },
  {
    evidence: NULLABLE_OBJECT,
    topic: NULLABLE_STRING,
    topics: { type: 'array', items: { type: 'string' } },
  },
)
