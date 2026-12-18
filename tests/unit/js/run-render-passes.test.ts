/**
 * render passes（depth / normal / object_index）的契约层：词表、manifest 协议、三态回执。
 *
 * 台账（issue #15）：
 *   - 请求的 pass 每个只回 manifest（path/frame/resolution/dtype/value_range/coord_space/
 *     unit/object_index_map），**原始像素数组只落盘**；
 *   - 缺 pass / manifest 缺字段 / object_index_map 为空 → verdict=degraded 且带明确 reason，
 *     绝不静默 pass（degraded ≠ 通过，AGENTS 硬规则）；
 *   - 宿主白名单别再静默丢键：lane 与 qc/preview/draft 标记必须活着到后端（#35 快车道）。
 *
 * 这个文件钉四层：
 *   ① 词表单一来源 passes.json（读失败直接抛，不静默退回空列表）；
 *   ② 两段命令尾段（前：写计划；后：收 manifest）与 PASSES 标记解析；
 *   ③ PASSES 标记 → 三态回执（缺项/degraded 的每一条理由）；
 *   ④ 工具层 passes 校验 + 回执呈现（manifest 摘要，不含数组）。
 *
 * http 层整体打桩（与 run-render-channels.test.ts 同一套写法）：这里测契约与判据，不是传输层。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type PostBody = Record<string, unknown>

const h = vi.hoisted(() => ({
  replies: [] as unknown[],
  calls: [] as Array<{ path: string; body: Record<string, unknown> }>,
}))

vi.mock('../../../src/host/backend/index.js', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual, ensureBackend: async () => true }
})

vi.mock('../../../src/host/http.js', () => ({
  backendPost: vi.fn(async (_port: number, url: string, body: Record<string, unknown>) => {
    h.calls.push({ path: url, body })
    const next = h.replies.shift()
    if (next === undefined) throw new Error('no scripted reply for ' + url)
    return next as PostBody
  }),
  backendJson: vi.fn(),
  fetchFrame: vi.fn(),
  leasedText: () => undefined,
  jsonPayload: (v: unknown) => v,
}))

import { executeJob } from '../../../src/tools/job/execute.js'
import { normalizePasses, RENDER_PASS_NAMES } from '../../../src/tools/job/execute.js'
import { formatJob, formatPasses, runHelp } from '../../../src/tools/job/presenter.js'
import {
  PASS_MANIFEST_FIELDS,
  PASS_NAMES,
  PASS_VOCAB_FILE,
  loadPassNames,
  parsePassMarker,
  parsePassPlanMarker,
  passReceiptFor,
  passReceiptFrom,
  passRepro,
  passesPostlude,
  passesPreRender,
  readManifest,
  requestedPasses,
} from '../../../runtime/execution/render-passes.js'

const fakeCtx = { get: () => undefined } as unknown as Parameters<typeof executeJob>[0]

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-passes-'))
}

function reply(body: PostBody): void {
  h.replies.push(body)
}

beforeEach(() => {
  h.replies = []
  h.calls = []
})

/** 一份"全齐"的 manifest：缺项测试都从它减字段，别各写一份。 */
function manifest(over: PostBody = {}): PostBody {
  return {
    path: path.join('out', 'passes', 'depth_0001.npy'),
    frame: 1,
    resolution: [640, 360],
    dtype: 'float32',
    value_range: [0.1, 12.5],
    coord_space: 'camera',
    unit: 'meter',
    object_index_map: null,
    ...over,
  }
}

function okPayload(over: PostBody = {}): PostBody {
  return {
    ok: true,
    frame: 1,
    passes: [
      { name: 'depth', status: 'ok', manifest: manifest(), reason: null },
      {
        name: 'object_index',
        status: 'ok',
        manifest: manifest({
          path: path.join('out', 'passes', 'object_index_0001.npy'),
          dtype: 'uint32',
          value_range: [0, 3],
          coord_space: 'index',
          unit: 'index',
          object_index_map: { 1: 'Cube', 2: 'Sphere', 3: 'Floor' },
        }),
        reason: null,
      },
    ],
    object_index_map: { 1: 'Cube', 2: 'Sphere', 3: 'Floor' },
    ...over,
  }
}

function textOf(out: unknown): string {
  return String((out as { text?: unknown } | null)?.text ?? '')
}

function errorCode(out: unknown): unknown {
  const envelope = (out as { envelope?: Record<string, unknown> } | null)?.envelope || {}
  return (envelope.error as Record<string, unknown> | undefined)?.code
}

describe('pass 词表（单一来源 passes.json）', () => {
  it('词表就是 depth/normal/object_index，且与宿主允许列表逐字一致', () => {
    const parsed: unknown = JSON.parse(fs.readFileSync(PASS_VOCAB_FILE, 'utf8'))
    expect(parsed).toEqual(['depth', 'normal', 'object_index'])
    expect([...PASS_NAMES]).toEqual(parsed)
    expect([...RENDER_PASS_NAMES]).toEqual(parsed)
  })

  it('读失败直接抛：缺文件 / 坏 JSON / 空列表都不是"没有 pass"', () => {
    const dir = tmp()
    expect(() => loadPassNames(path.join(dir, 'nope.json'))).toThrow()
    const bad = path.join(dir, 'bad.json')
    fs.writeFileSync(bad, '{ not json')
    expect(() => loadPassNames(bad)).toThrow()
    const empty = path.join(dir, 'empty.json')
    fs.writeFileSync(empty, '[]')
    expect(() => loadPassNames(empty)).toThrow(/词表损坏/)
    const blanks = path.join(dir, 'blanks.json')
    fs.writeFileSync(blanks, '["depth", "  "]')
    expect(() => loadPassNames(blanks)).toThrow(/词表损坏/)
  })

  it('requestedPasses 去空白、去重、保序，也收逗号分隔的字符串', () => {
    expect(requestedPasses({})).toEqual([])
    expect(requestedPasses({ passes: ['depth', ' depth ', '', 'normal'] })).toEqual([
      'depth',
      'normal',
    ])
    expect(requestedPasses({ passes: 'depth, normal,depth' })).toEqual(['depth', 'normal'])
    expect(requestedPasses({ passes: 42 })).toEqual([])
  })
})

describe('两段命令尾段与标记解析', () => {
  it('没请求 pass 时一个参数都不加（旧行为不变）', () => {
    expect(passesPreRender({ file: 'a.blend' }, '/out')).toEqual([])
    expect(passesPostlude({ file: 'a.blend' }, '/out')).toEqual([])
  })

  it('请求了 pass 才追加 --python-expr，且带 passes_impl/capture.py 与各自的标记', () => {
    const pre = passesPreRender({ passes: ['depth', 'object_index'] }, '/out')
    const post = passesPostlude({ passes: ['depth', 'object_index'] }, '/out')
    expect(pre[0]).toBe('--python-expr')
    expect(post[0]).toBe('--python-expr')
    for (const script of [pre[1], post[1]]) {
      // JSON.stringify 会把 Windows 的 \ 转义，所以只认文件名片段 + 真正解析回 spec。
      expect(script).toContain('passes_impl')
      expect(script).toContain('capture.py')
      const embedded = script.match(/_dsh_passes_spec = _dsh_pjson\.loads\("(.*)"\)/)
      expect(embedded, script).not.toBe(null)
      expect(JSON.parse(JSON.parse('"' + (embedded as RegExpMatchArray)[1] + '"'))).toEqual({
        passes: ['depth', 'object_index'],
        outdir: '/out',
        file: null,
      })
    }
    expect(pre[1]).toContain('prepare_passes')
    expect(pre[1]).toContain('PASSES_PLAN')
    expect(post[1]).toContain('run_passes')
    expect(post[1]).toContain('PASSES "')
    // 尾段自己吞异常并打印标记：作业过了必须有证据，不能静默没有回执。
    expect(post[1]).toContain('except Exception as _dsh_pe:')
  })

  it('解析最后一条标记（坏 JSON 不抛）', () => {
    const stdout = [
      'PASSES {"ok": true, "passes": []}',
      'noise',
      'PASSES {"ok": true, "passes": [{"name": "depth", "status": "ok"}]}',
      'PASSES { broken',
    ].join(String.fromCharCode(10))
    expect(parsePassMarker(stdout)).toEqual({
      ok: true,
      passes: [{ name: 'depth', status: 'ok' }],
    })
    expect(parsePassPlanMarker('PASSES_PLAN {"ok": true, "passes": ["depth"]}')).toEqual({
      ok: true,
      passes: ['depth'],
    })
    expect(parsePassMarker('')).toBeUndefined()
  })

  it('passReceiptFor 从 stdout 折回执；没请求 pass 时返回 null', () => {
    expect(passReceiptFor({ file: 'a.blend' }, 'PASSES {"ok": true}')).toBe(null)
    const receipt = passReceiptFor(
      { passes: ['depth'] },
      'PASSES ' +
        JSON.stringify({
          ok: true,
          passes: [{ name: 'depth', status: 'ok', manifest: manifest() }],
        }),
    )
    expect(receipt?.verdict).toBe('pass')
  })
})

describe('三态回执：degraded 绝不静默变 pass', () => {
  it('全齐 + 映射非空 → pass', () => {
    const receipt = passReceiptFrom(okPayload(), { passes: ['depth', 'object_index'] })
    expect(receipt?.verdict).toBe('pass')
    expect(receipt?.evidence.reason).toBe(null)
    expect(receipt?.evidence.object_index_map_size).toBe(3)
    expect(receipt?.evidence.passes_receipt).toBe('present')
  })

  it('没回 PASSES 标记 → degraded（没有证据不等于通过）', () => {
    const receipt = passReceiptFrom(undefined, { passes: ['depth'] })
    expect(receipt?.verdict).toBe('degraded')
    expect(receipt?.evidence.passes_receipt).toBe('missing')
    expect(receipt?.evidence.missing).toEqual(['depth'])
    expect(receipt?.evidence.reason).toContain('PASSES')
  })

  it('请求的 pass 没回 → degraded 并点名缺哪个', () => {
    const receipt = passReceiptFrom(okPayload(), { passes: ['depth', 'normal'] })
    expect(receipt?.verdict).toBe('degraded')
    expect(receipt?.evidence.missing).toEqual(['normal'])
    expect(receipt?.evidence.reason).toContain('缺少 pass：normal')
  })

  it('manifest 缺任一项 → degraded，且缺的字段列出来', () => {
    const broken = manifest()
    delete broken.unit
    const receipt = passReceiptFrom(
      { ok: true, passes: [{ name: 'depth', status: 'ok', manifest: broken }] },
      { passes: ['depth'] },
    )
    expect(receipt?.verdict).toBe('degraded')
    expect(receipt?.passes[0].missing_fields).toEqual(['unit'])
    expect(receipt?.evidence.reason).toContain('manifest 缺字段')
  })

  it('object_index_map 为空/缺失 → degraded（整数值还原不出对象名）', () => {
    const noMap = {
      ok: true,
      passes: [
        { name: 'object_index', status: 'ok', manifest: manifest({ object_index_map: {} }) },
      ],
    }
    for (const payload of [
      noMap,
      { ...noMap, object_index_map: {} },
      { ...noMap, object_index_map: null },
    ]) {
      const receipt = passReceiptFrom(payload, { passes: ['object_index'] })
      expect(receipt?.verdict).toBe('degraded')
      expect(receipt?.evidence.object_index_map).toBe(null)
      expect(receipt?.evidence.reason).toContain('object_index_map')
    }
    // 映射只在条目 manifest 里也认（PR2 采集侧可能不带顶层那份）。
    const viaEntry = passReceiptFrom(
      {
        ok: true,
        passes: [
          {
            name: 'object_index',
            status: 'ok',
            manifest: manifest({ object_index_map: { 7: 'Cube' } }),
          },
        ],
      },
      { passes: ['object_index'] },
    )
    expect(viaEntry?.verdict).toBe('pass')
    expect(viaEntry?.evidence.object_index_map).toEqual({ '7': 'Cube' })
  })

  it('skipped/error 的 pass、未知 pass、ok=false 都落在 degraded/fail 的恰当一侧', () => {
    const skipped = passReceiptFrom(
      { ok: true, passes: [{ name: 'depth', status: 'skipped', reason: 'no manifest' }] },
      { passes: ['depth'] },
    )
    expect(skipped?.verdict).toBe('degraded')
    expect(skipped?.evidence.reason).toContain('depth skipped：no manifest')

    const unknown = passReceiptFrom(okPayload(), { passes: ['depth', 'beauty'] })
    expect(unknown?.verdict).toBe('degraded')
    expect(unknown?.evidence.unknown).toEqual(['beauty'])
    expect(unknown?.evidence.reason).toContain('未知的 pass：beauty')

    const crashed = passReceiptFrom(
      { ok: false, passes: [], error: 'RuntimeError: boom' },
      { passes: ['depth'] },
    )
    expect(crashed?.verdict).toBe('fail')
    expect(crashed?.evidence.passes_receipt).toBe('malformed')
    expect(crashed?.evidence.error).toBe('RuntimeError: boom')

    // 只是某个 pass 崩了、别的还在 → degraded，不是 fail（不能把作业判成渲染失败）。
    const partial = passReceiptFrom(
      { ok: false, passes: [{ name: 'depth', status: 'ok', manifest: manifest() }], error: 'x' },
      { passes: ['depth'] },
    )
    expect(partial?.verdict).toBe('degraded')
  })
})

describe('manifest 结构冻结 + 大数组不进回执', () => {
  it('manifest 正好是那八项（多一项少一项都不算冻结）', () => {
    expect([...PASS_MANIFEST_FIELDS]).toEqual([
      'path',
      'frame',
      'resolution',
      'dtype',
      'value_range',
      'coord_space',
      'unit',
      'object_index_map',
    ])
    const read = readManifest(manifest())
    expect(read.missing).toEqual([])
    expect(Object.keys(read.manifest || {}).sort()).toEqual([...PASS_MANIFEST_FIELDS].sort())
  })

  it('缺 object_index_map 这个键本身也算缺项（值可以是 null）', () => {
    const raw = manifest()
    delete raw.object_index_map
    expect(readManifest(raw).missing).toContain('object_index_map')
    expect(readManifest(raw).manifest).toBe(null)
  })

  it('像素数组只记名字、不进回执文本', () => {
    const pixels = Array.from({ length: 4096 }, (_v, i) => i * 0.001)
    const payload = okPayload({ depth_values: pixels })
    const entries = payload.passes as Array<Record<string, unknown>>
    const depthManifest = entries[0].manifest as PostBody
    depthManifest.pixels = pixels
    const receipt = passReceiptFrom(payload, { passes: ['depth', 'object_index'] })
    expect(receipt?.verdict).toBe('pass')
    expect(receipt?.evidence.arrays_stripped).toEqual(['depth_values', 'passes[].manifest.pixels'])
    const text = JSON.stringify(receipt)
    expect(text).not.toContain('4.095')
    expect(text.length).toBeLessThan(4000)
    const shown = formatPasses({ passes: receipt }).join(String.fromCharCode(10))
    expect(shown).not.toContain('4.095')
    expect(shown).toContain('depth · ok')
    expect(shown).toContain('objects=3')
    expect(shown).toContain('repro')
  })

  it('retains only the capture-specific summary supplied by Blender', () => {
    const summary = '/out/passes/capture-01/passes-manifest.json'
    const receipt = passReceiptFrom(okPayload({ summary }), { passes: ['depth', 'object_index'] })
    expect(receipt?.summary).toBe(summary)
    expect(formatPasses({ passes: receipt })).toContain('manifest ' + summary)
    expect(passReceiptFrom(okPayload(), { passes: ['depth'] })).not.toHaveProperty('summary')
  })

  it('repro 能直接抄回同一组参数', () => {
    const repro = passRepro({ file: 'C:/w/a.blend', frames: '1-3', passes: ['depth', 'normal'] })
    expect(repro).toContain('kind="render"')
    expect(repro).toContain('passes=["depth","normal"]')
    expect(passRepro({ file: 'a.blend', passes: ['depth'] })).toContain('file="a.blend"')
  })
})

describe('工具层：passes 校验 + 快车道标记不被静默丢弃', () => {
  function submitted(mark = 0): PostBody {
    const call = h.calls.slice(mark).find((c) => c.path === '/job' && c.body.op === 'submit')
    if (!call) throw new Error('no submit posted')
    return call.body
  }

  function jobReply(over: PostBody = {}): PostBody {
    return {
      ok: true,
      job: {
        id: 'job-passes',
        kind: 'render',
        state: 'queued',
        slot: 'gpu',
        priority: 0,
        lane: 'interactive',
        ...over,
      },
    }
  }

  it('默认不请求 pass → 后端 payload 里没有 passes 键（旧行为不变）', async () => {
    reply(jobReply())
    await executeJob(fakeCtx, 9871, { action: 'submit', kind: 'render' })
    expect(submitted()).not.toHaveProperty('passes')
    expect(submitted().channels).toEqual(['render'])
  })

  it('passes 去重后进 payload；lane 与 qc/preview/draft 标记一并放行', async () => {
    reply(jobReply())
    const out = await executeJob(fakeCtx, 9871, {
      action: 'submit',
      kind: 'render',
      render: {
        passes: ['depth', 'depth', 'object_index'],
        lane: 'interactive',
        qc: true,
        preview: false,
      },
    })
    const body = submitted()
    expect(body.passes).toEqual(['depth', 'object_index'])
    expect(body.lane).toBe('interactive')
    expect(body.qc).toBe(true)
    expect(body.preview).toBe(false)
    // 车道得能回到回执里：否则"快车道生效了没有"只能靠猜。
    expect((out as { lane?: unknown }).lane).toBe('interactive')
    expect(textOf(out)).toContain('lane')
  })

  it('passes 也收逗号分隔字符串，qc/preview/draft 在 headless 上同样不被丢掉', async () => {
    reply(jobReply({ kind: 'headless', lane: 'heavy' }))
    await executeJob(fakeCtx, 9871, {
      action: 'submit',
      kind: 'render',
      render: { passes: 'depth,normal' },
    })
    expect(submitted().passes).toEqual(['depth', 'normal'])

    const mark = h.calls.length
    reply(jobReply({ kind: 'headless' }))
    await executeJob(fakeCtx, 9871, {
      action: 'submit',
      kind: 'headless',
      headless: { script: 'print(1)', lane: 'heavy', qc: true },
    })
    expect(submitted(mark).lane).toBe('heavy')
    expect(submitted(mark).qc).toBe(true)
  })

  it('未知 pass / 空列表 / 非字符串项 → invalid_params，且一个作业都不提交', async () => {
    for (const passes of [['beauty'], [], [1], 42]) {
      const out = await executeJob(fakeCtx, 9871, {
        action: 'submit',
        kind: 'render',
        render: { passes },
      })
      expect(errorCode(out), JSON.stringify(passes)).toBe('invalid_params')
      expect(textOf(out)).toMatch(/passes|render pass/)
    }
    expect(h.calls.filter((c) => c.path === '/job')).toHaveLength(0)
    expect(normalizePasses(['normal'])).toEqual({ passes: ['normal'] })
    expect(normalizePasses(undefined)).toEqual({ passes: [] })
  })

  it('headless 不接受 passes（没有 pass manifest 可回）', async () => {
    const out = await executeJob(fakeCtx, 9871, {
      action: 'submit',
      kind: 'headless',
      headless: { script: 'print(1)', passes: ['depth'] },
    })
    expect(errorCode(out)).toBe('invalid_params')
    expect(textOf(out)).toContain('passes 只对 kind=render 有效')
  })

  it('status 文本把 passes 回执画出来，help 里能查到 passes 与 lane', () => {
    const job = {
      id: 'job-passes',
      kind: 'render',
      state: 'completed',
      slot: 'gpu',
      priority: 0,
      lane: 'heavy',
      result: {
        parsed: { passes: passReceiptFrom(okPayload(), { passes: ['depth', 'object_index'] }) },
      },
    }
    const lines = formatJob(job).join(String.fromCharCode(10))
    expect(lines).toContain('lane    heavy')
    expect(lines).toContain('passes   verdict=pass')
    expect(lines).toContain('depth · ok')
    expect(lines).toContain('object_index · ok')
    // 回执里的 manifest 摘要不带数组；parsed 那一行是既有行为（clip 到 1200 字符）。
    expect(lines).toContain('objects=3')
    const help = runHelp()
    expect(help).toContain('passes=')
    expect(help).toContain('lane=interactive|heavy')
  })
})

it('preserves optional verified raster metadata and does not invent a crop origin', () => {
  const original = {
    path: '/test/object_index.npy',
    frame: 1,
    resolution: [32, 18],
    dtype: 'uint32',
    value_range: [0, 2],
    coord_space: 'index',
    unit: 'index',
    object_index_map: { '2': 'Front' },
  }
  const raster = { full_resolution: [64, 48], origin: [16, 18] }
  expect(readManifest(original).manifest).not.toHaveProperty('raster')
  expect(readManifest({ ...original, raster: null }).manifest?.raster).toBeNull()
  expect(readManifest({ ...original, raster }).manifest?.raster).toEqual(raster)
  expect(
    readManifest({ ...original, raster: { ...raster, origin: [33, 18] } }).manifest?.raster,
  ).toBeNull()
  expect(
    readManifest({ ...original, raster: { ...raster, origin: ['16', 18] } }).manifest?.raster,
  ).toBeNull()
})
