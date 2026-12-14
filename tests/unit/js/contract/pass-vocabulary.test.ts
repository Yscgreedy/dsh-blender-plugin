import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { JOB_OUTPUT_SCHEMA } from '../../../../src/tools/output-schema.js'
import { passReceiptFrom } from '../../../../runtime/execution/render-passes.js'
import { pkgPath } from '../../../helpers/pkg'

// render pass 词表与 manifest 结构的单源门（issue #15）。
//
// 唯一来源：runtime/py/render/passes_impl/passes.json
//   · runtime/execution/render-passes.ts —— 直接读这个文件（命令尾段与三态回执）
//   · runtime/py/render/passes_impl/manifest.py —— 直接读同目录的同一份文件（numpy 落盘侧）
//   · src/tools/job/execute.ts —— 宿主层不能 import runtime 源码，保留一份模型面允许列表；
//     它必须与 JSON 完全一致（这里是宿主侧唯一的 parity 断言）。
//
// manifest 八项同样两边冻结：JS 的 PASS_MANIFEST_FIELDS 与 Python 的 MANIFEST_FIELDS 必须逐项相等，
// 否则"字段齐全"的判据会在两侧各说各话（JS 判 pass、Python 少写一项 = 静默漏证据）。

const CANONICAL = 'runtime/py/render/passes_impl/passes.json'
const HOST_ALLOWLIST = 'src/tools/job/execute.ts'
const CONSUMERS = [
  'runtime/execution/render-passes.ts',
  'runtime/py/render/passes_impl/manifest.py',
]
const FROZEN_FIELDS = [
  'path',
  'frame',
  'resolution',
  'dtype',
  'value_range',
  'coord_space',
  'unit',
  'object_index_map',
]

const QUOTED = /'([^'\n]+)'|"([^"\n]+)"/g

function read(relative: string): string {
  return fs.readFileSync(pkgPath(relative), 'utf8')
}

function quoted(source: string): string[] {
  const out: string[] = []
  for (const match of source.matchAll(QUOTED)) {
    const value = match[1] ?? match[2] ?? ''
    if (value) out.push(value)
  }
  return out
}

describe('render pass vocabulary (single source)', () => {
  it('canonical JSON is the frozen depth/normal/object_index list', () => {
    const parsed: unknown = JSON.parse(read(CANONICAL))
    expect(parsed).toEqual(['depth', 'normal', 'object_index'])
    const names = parsed as string[]
    expect(new Set(names).size).toBe(names.length)
    expect(names).toContain('object_index')
  })

  it('host allowlist stays byte-for-byte equal to the canonical list', () => {
    const canonical = JSON.parse(read(CANONICAL)) as string[]
    const host = read(HOST_ALLOWLIST)
    const match = host.match(/export const RENDER_PASS_NAMES\s*=\s*\[([\s\S]*?)\]/)
    expect(match, HOST_ALLOWLIST + ': 找不到 RENDER_PASS_NAMES 允许列表').not.toBe(null)
    expect(quoted((match as RegExpMatchArray)[1]), '宿主允许列表与 passes.json 漂移').toEqual(
      canonical,
    )
  })

  it('runtime and python consumers read the canonical file instead of copying literals', () => {
    for (const file of CONSUMERS) {
      const text = read(file)
      expect(text, file + ' 没有引用 passes.json').toContain('passes.json')
      expect(
        /PASS_NAMES\s*=\s*\[[\s\S]*?\]/.test(text) || /PASS_NAMES\s*=\s*\([\s\S]*?\)/.test(text),
        file + ' 仍然手写字面量 PASS_NAMES（应读 passes.json）',
      ).toBe(false)
    }
  })
})

describe('pass manifest shape (frozen on both sides)', () => {
  function tuple(source: string, name: string): string[] {
    const match = source.match(new RegExp(name + '\\s*=\\s*[\\(\\[]([\\s\\S]*?)[\\)\\]]'))
    expect(match, '找不到 ' + name).not.toBe(null)
    return quoted((match as RegExpMatchArray)[1]).filter((value) => !value.includes('/'))
  }

  it('JS and Python agree on the eight manifest fields', () => {
    const ts = tuple(read('runtime/execution/render-passes.ts'), 'PASS_MANIFEST_FIELDS')
    const py = tuple(read('runtime/py/render/passes_impl/manifest.py'), 'MANIFEST_FIELDS')
    expect(ts).toEqual(FROZEN_FIELDS)
    expect(py).toEqual(FROZEN_FIELDS)
  })
})

describe('blender_job output schema carries the passes receipt', () => {
  it('accepts a realistic passes receipt without violations', () => {
    const receipt = passReceiptFrom(
      {
        ok: true,
        frame: 1,
        passes: [
          {
            name: 'depth',
            status: 'ok',
            manifest: {
              path: 'out/passes/depth_0001.npy',
              frame: 1,
              resolution: [640, 360],
              dtype: 'float32',
              value_range: [0.1, 12.5],
              coord_space: 'camera',
              unit: 'meter',
              object_index_map: null,
            },
          },
        ],
      },
      { passes: ['depth'] },
    )
    expect(receipt?.verdict).toBe('pass')
    const schema = valueSchemaSpecToJsonSchema(JOB_OUTPUT_SCHEMA)
    const violations = validateJsonSchemaValue(
      schema,
      { text: 'RUN job-1 · render · completed', passes: receipt },
      'value',
    )
    expect(violations).toEqual([])
    // passes/lane 与 channels 同处回执信封的 schema 表面（模型面能看到这两个字段的形状）。
    const schemaJson = JSON.stringify(valueSchemaSpecToJsonSchema(JOB_OUTPUT_SCHEMA))
    expect(schemaJson).toContain('"passes"')
    expect(schemaJson).toContain('"lane"')
  })

  it('keeps the model tool surface at 7 (the lock, not the plan text, decides)', () => {
    const lock = JSON.parse(read('tests/fixtures/capability.lock.json')) as {
      tools_count: number
      tools: string[]
    }
    expect(lock.tools_count).toBe(7)
    expect(lock.tools).toContain('blender_job')
  })
})
