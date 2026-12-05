/**
 * R2 (#51) Schema contract:
 *  - Zero `ANY_SCHEMA` across all 7 registered tools;
 *  - Real `@deepseek-ai/dsh-tools` `renderToolsSdk()` typed output projection;
 *  - Runtime `validateJsonSchemaValue` passes on realistic tool outputs;
 *  - Total input schema JSON <= 6,500 chars / <= 2,200 estimated tokens;
 *  - Zero legacy migration prose (`旧工具迁移`, `blender_rt_`) in descriptions;
 *  - `blender_inspect(topic=...)` offline progressive domain docs.
 */
import fs from 'node:fs'
import {
  parameterSchemaSpecToJsonSchema,
  renderToolsSdk,
  validateJsonSchemaValue,
  valueSchemaSpecToJsonSchema,
} from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { toolError } from '../../../../src/tools/errors'
import { executeInspect } from '../../../../src/tools/inspect/execute'
import { INSPECT_TOPICS } from '../../../../src/tools/inspect/topics'
import { submitEnvelope } from '../../../../src/tools/job/presenter'
import { receiptV2 } from '../../../../src/tools/receipt'
import { ALL_TOOL_SPECS, findToolSpec } from '../../../../src/tools/registry'
import { toDshParameters } from '../../../../src/tools/spec'
import { pkgPath } from '../../../helpers/pkg'

describe('R2 typed output.schema & schema token budget (#51)', () => {
  it('registers strong typed object outputSchema on all 7 tools with zero ANY_SCHEMA', () => {
    expect(ALL_TOOL_SPECS).toHaveLength(7)
    for (const spec of ALL_TOOL_SPECS) {
      expect(spec.outputSchema.type, spec.name).toBe('object')
      expect(spec.outputSchema.additionalProperties, spec.name).toBe(true)
      expect(spec.outputSchema.properties?.envelope, spec.name).toBeDefined()
    }
    const indexSrc = fs.readFileSync(pkgPath('src', 'tools', 'index.ts'), 'utf8')
    expect(indexSrc).not.toContain('ANY_SCHEMA')
    expect(indexSrc).toContain('spec.outputSchema')
  })

  it('projects typed ToolOutputMap shapes via @deepseek-ai/dsh-tools renderToolsSdk()', () => {
    const sdkSchemas: Parameters<typeof renderToolsSdk>[0] = ALL_TOOL_SPECS.map((spec) => ({
      name: spec.name,
      description: spec.description,
      parameters: parameterSchemaSpecToJsonSchema(
        toDshParameters(spec.parameters) as unknown as Parameters<
          typeof parameterSchemaSpecToJsonSchema
        >[0],
      ) as unknown as Parameters<typeof renderToolsSdk>[0][number]['parameters'],
      output: valueSchemaSpecToJsonSchema(spec.outputSchema),
    }))

    const sdk = renderToolsSdk(sdkSchemas)
    for (const spec of ALL_TOOL_SPECS) {
      expect(sdk).toContain(`${spec.name}: {`)
      expect(sdk).not.toContain(`${spec.name}: unknown`)
    }
    expect(sdk).toContain('envelope?:')
    expect(sdk).toContain('job_id?:')
    expect(sdk).toContain('px_per_mm?:')
    expect(sdk).toContain('topics?:')
  })

  it('validates realistic runtime tool outputs against outputSchema with zero violations', () => {
    const samples: Record<string, unknown[]> = {
      blender_session: [
        {
          text: 'SESSION list (0)',
          evidence: { local_processes: [] },
          addon: { connected: false },
        },
        toolError('session_required', '需要 GUI 会话', '先 attach'),
      ],
      blender_tx: [
        {
          text: 'TX checkpoint ok',
          envelope: receiptV2({ op: 'checkpoint', target: 'gui', label: 'cp-1', verdict: 'pass' }),
        },
        toolError('invalid_params', 'bad label', 'pass label'),
      ],
      blender_op: [
        {
          text: 'OP status ok',
          envelope: receiptV2({ action: 'plan', op: 'status', verdict: 'pass' }),
          images: [],
        },
        toolError('unknown_op', '未知算子', 'op=catalog'),
      ],
      blender_py: [
        {
          text: 'PY ok',
          envelope: receiptV2({ target: 'gui', outcome: 'complete', verdict: 'pass' }),
          image: { type: 'image', path: '/tmp/frame.png' },
        },
        toolError('outcome_unknown', 'timeout', 'blender_tx op=rollback'),
      ],
      blender_see: [
        {
          text: 'SEE viewport 1024x576',
          image: { type: 'image', path: '/tmp/see.png' },
          envelope: receiptV2({ target: 'gui', mode: 'frame', width: 1024, height: 576 }),
        },
        toolError('invalid_params', 'bad aspect', 'use 16:9'),
      ],
      blender_job: [
        {
          text: 'RUN job-1 · render · queued',
          envelope: submitEnvelope(
            { id: 'job-1', kind: 'render', state: 'queued', slot: 'gpu', priority: 0 },
            0,
            '/tmp/work',
          ),
        },
        toolError('job_not_found', 'missing job', 'action=list'),
      ],
      blender_inspect: [
        {
          text: '# target 寻址规范',
          topic: 'target',
          topics: [...INSPECT_TOPICS],
          envelope: receiptV2({ op: 'blender_inspect', topic: 'target', verdict: 'pass' }),
        },
        toolError('wrong_tool', 'use blender_py', 'blender_py'),
      ],
    }

    for (const [toolName, list] of Object.entries(samples)) {
      const spec = findToolSpec(toolName)!
      const schema = valueSchemaSpecToJsonSchema(spec.outputSchema)
      for (const sample of list) {
        const violations = validateJsonSchemaValue(schema, sample, 'value')
        expect(violations, `${toolName}: ${JSON.stringify(sample)}`).toEqual([])
      }
    }
  })

  it('keeps total tool schema JSON <= 6,500 chars (<= 2,200 tokens) and free of legacy migration prose', () => {
    const serialized = JSON.stringify(
      ALL_TOOL_SPECS.map(({ name, description, parameters }) => ({
        name,
        description,
        parameters,
      })),
    )
    const estTokens = Math.ceil(serialized.length / 3)
    expect(serialized.length).toBeLessThanOrEqual(6500)
    expect(estTokens).toBeLessThanOrEqual(2200)

    for (const spec of ALL_TOOL_SPECS) {
      expect(spec.description, spec.name).not.toContain('旧工具迁移')
      expect(spec.description, spec.name).not.toContain('blender_rt_')
    }
  })

  it('serves blender_inspect(topic=...) completely offline without Gateway', async () => {
    for (const topic of ['index', 'target', 'see', 'job', 'tx', 'py', 'op', 'session', 'collab']) {
      const res = (await executeInspect(0, { topic })) as Record<string, unknown>
      expect(res.topic).toBe(topic)
      expect(Array.isArray(res.topics)).toBe(true)
      expect(typeof res.text).toBe('string')
      expect((res.text as string).length).toBeGreaterThan(20)
    }

    const bad = (await executeInspect(0, { topic: 'nonexistent_topic' })) as {
      text: string
      envelope: { error: { code: string; next_action: string } }
    }
    expect(bad.envelope.error.code).toBe('invalid_params')
    expect(bad.envelope.error.next_action).toContain('index | target')
  })
})
