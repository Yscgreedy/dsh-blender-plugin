import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { OP_OUTPUT_SCHEMA } from '../../../src/tools/output-schema.js'
import { receiptV2 } from '../../../src/tools/receipt.js'

describe('output-schema PTC compatibility', () => {
  it('accepts domain-specific verdict strings and nullable warnings in OP_OUTPUT_SCHEMA', () => {
    const schema = valueSchemaSpecToJsonSchema(OP_OUTPUT_SCHEMA)
    const samples = [
      {
        text: 'OP img_digest ok',
        envelope: receiptV2({
          op: 'img_digest',
          verdict: 'needs_scale',
          summary: 'scale unknown',
          warnings: null,
        }),
      },
      {
        text: 'OP img_measure ok',
        envelope: receiptV2({
          op: 'img_measure',
          verdict: 'measured',
          summary: '6 rows',
        }),
      },
      {
        text: 'OP gate_run ok',
        envelope: receiptV2({
          op: 'gate_run',
          verdict: 'pass',
        }),
      },
    ]

    for (const sample of samples) {
      const violations = validateJsonSchemaValue(schema, sample, 'value')
      expect(violations, JSON.stringify(sample)).toEqual([])
    }
  })
})
