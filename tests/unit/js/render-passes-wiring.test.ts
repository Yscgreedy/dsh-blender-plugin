/**
 * #15 PR2a passes 接线：job-args 尾段 / spawn-executor 嵌套回执 / perf 池读数。
 *
 * 契约层在 PR1（34d3691）已经落地（runtime/execution/render-passes.ts 的
 * passesPreRender / passesPostlude / passReceiptFor）。这个文件钉的是**接线**：
 *   ① 不请求 passes 时渲染 argv 与回执逐字不变（零副作用，旧作业不能因为接线变样）；
 *   ② 请求 passes 时两段尾段落在 -a 两侧：渲染前 PASSES_PLAN、渲染后 PASSES；
 *   ③ result.parsed.passes 是**嵌套对象** —— channels 平铺的 verdict/evidence/repro 不被撞掉；
 *   ④ action=perf 的文本画出 pools 两个池（GUI 池 / 无头池），既有 lanes/reserve 两行不动。
 *
 * 断言一律落在**解析后的 argv** 上（按 --python-expr 成对定位），不是"子串存在"。
 */
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { afterAll, describe, expect, it } from 'vitest'
import { buildJobArgs } from '../../../runtime/core/queue/job-args.js'
import { SpawnJobExecutor } from '../../../runtime/core/queue/spawn-executor.js'
import type { SpawnExecutorOptions } from '../../../runtime/core/queue/spawn-executor.js'
import { queueSnapshot } from '../../../runtime/core/queue/scheduler.js'
import { DEFAULT_CAPACITY } from '../../../runtime/core/queue/types.js'
import type {
  JobKind,
  JobRecord,
  JobState,
  QueueCapacity,
} from '../../../runtime/core/queue/types.js'
import { formatPerf } from '../../../src/tools/job/presenter.js'

type PostBody = Record<string, unknown>

const dirs: string[] = []

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function blendFile(): string {
  const file = path.join(tempDir('dsh-passes-wiring-'), 'scene.blend')
  fs.writeFileSync(file, 'fake-blend')
  return file
}

afterAll(() => {
  while (dirs.length) fs.rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function renderJob(params: PostBody, id = 'job-passes-wiring'): JobRecord {
  return {
    id,
    kind: 'render',
    params,
    state: 'queued',
    priority: 0,
    slot: 'gpu',
    owner: { hostId: 'h', dshSessionId: 'd', agentId: 'a' },
    createdAt: 1,
    updatedAt: 1,
    assignedAt: null,
    startedAt: null,
    finishedAt: null,
    pid: null,
    decision: null,
    result: null,
    artifacts: [],
    logs: { stdout: '', stderr: '' },
    error: null,
    events: [],
  }
}

function renderArgs(params: PostBody): { args: string[]; outdir: string | null } {
  const built = buildJobArgs(renderJob(params), tempDir('dsh-passes-args-'))
  return { args: built.args, outdir: built.outdir }
}

interface ExprArg {
  /** argv 里 --python-expr 那一项的下标（脚本在 at+1）。 */
  at: number
  script: string
}

/** 按 --python-expr 成对切 argv：顺序断言必须基于这个结构，不能只看子串。 */
function exprArgs(args: string[]): ExprArg[] {
  const out: ExprArg[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--python-expr') out.push({ at: i, script: String(args[i + 1] ?? '') })
  }
  return out
}

function planOf(args: string[]): ExprArg {
  const found = exprArgs(args).filter((e) => e.script.includes('prepare_passes'))
  if (found.length !== 1) throw new Error('期望正好一段 PASSES_PLAN 前段，实际 ' + found.length)
  return found[0]
}

function postludeOf(args: string[]): ExprArg {
  const found = exprArgs(args).filter((e) => e.script.includes('run_passes'))
  if (found.length !== 1) throw new Error('期望正好一段 PASSES 后段，实际 ' + found.length)
  return found[0]
}

/** 尾段里的 spec 是"JSON 里的 JSON"：先解字符串字面量再解对象。 */
function embeddedSpec(script: string): unknown {
  const matched = script.match(/_dsh_passes_spec = _dsh_pjson\.loads\("(.*)"\)/)
  if (!matched) throw new Error('尾段里没有内嵌 spec：' + script.slice(0, 200))
  return JSON.parse(JSON.parse('"' + matched[1] + '"'))
}

describe('#15 PR2a job-args：passes 尾段', () => {
  it('不请求 passes 时渲染 argv 逐字不变（零副作用）', () => {
    const file = blendFile()
    const plain = renderArgs({ file, frames: [1, 2] }).args
    // 没有 passes 键 / 空数组 / 只有空白项：都必须是"一个参数都不加"。
    expect(renderArgs({ file, frames: [1, 2], passes: [] }).args).toEqual(plain)
    expect(renderArgs({ file, frames: [1, 2], passes: ['  '] }).args).toEqual(plain)
    // 一个 passes 的尾巴都不许出现；argv 结尾仍是既有的 -s/-e/-a。
    expect(plain.filter((a) => a.includes('passes_impl'))).toEqual([])
    expect(plain.slice(-5)).toEqual(['-s', '1', '-e', '2', '-a'])
    // 只有渲染前导那一个 --python-expr（前导里不带 passes 尾段）。
    const exprs = exprArgs(plain)
    expect(exprs).toHaveLength(1)
    expect(exprs[0].script).not.toContain('passes_impl')
  })

  it('请求 passes 时前段整对排在 -a 之前、后段整对排在 -a 之后', () => {
    const file = blendFile()
    const outdir = path.join(tempDir('dsh-passes-out-'), 'out')
    const args = renderArgs({
      file,
      frames: [1, 1],
      passes: ['depth', 'object_index'],
      outdir,
    }).args
    const renderAt = args.indexOf('-a')
    expect(renderAt).toBeGreaterThan(0)
    const plan = planOf(args)
    const post = postludeOf(args)
    // 成对定位：--python-expr 与它的脚本必须整体落在 -a 的正确一侧。
    expect(args[plan.at]).toBe('--python-expr')
    expect(args[post.at]).toBe('--python-expr')
    expect(plan.at + 1).toBeLessThan(renderAt)
    expect(post.at).toBeGreaterThan(renderAt)
    // 渲染参数本身没被挪动：-s/-e/-a 仍是连续三项，-a 仍是最后一项渲染参数。
    expect(args.slice(renderAt - 4, renderAt + 1)).toEqual(['-s', '1', '-e', '1', '-a'])
    // 两段尾段各自认得自己的入口与标记，spec 里带的是本次的 passes/outdir/file。
    expect(args[plan.at + 1]).toContain('passes_impl')
    expect(args[plan.at + 1]).toContain('PASSES_PLAN')
    expect(args[post.at + 1]).toContain('passes_impl')
    expect(args[post.at + 1]).toContain('PASSES "')
    expect(embeddedSpec(args[plan.at + 1])).toEqual({
      passes: ['depth', 'object_index'],
      outdir,
      file,
      frames: [1, 1],
    })
    expect(embeddedSpec(args[post.at + 1])).toEqual({
      passes: ['depth', 'object_index'],
      outdir,
      file,
      frames: [1, 1],
    })
    // 后段是 render 分支的最后一对参数（渲染收尾之后没有别的 argv）。
    expect(post.at).toBe(args.length - 2)
  })

  it('与既有 channels 收尾并列：argv 顺序是 前导 → PASSES_PLAN → -a → channels → PASSES', () => {
    const file = blendFile()
    const outdir = path.join(tempDir('dsh-passes-both-'), 'out')
    const args = renderArgs({
      file,
      frames: [1, 1],
      channels: ['render', 'alpha'],
      passes: ['depth'],
      outdir,
    }).args
    const order = exprArgs(args).map((expr) => {
      if (expr.script.includes('prepare_passes')) return 'passes-plan'
      if (expr.script.includes('run_passes')) return 'passes-post'
      if (expr.script.includes('channels_impl')) return 'channels'
      return 'render-prelude'
    })
    expect(order).toEqual(['render-prelude', 'passes-plan', 'channels', 'passes-post'])
    // -a 夹在计划段与两段收尾之间。
    const channels = exprArgs(args).filter((e) => e.script.includes('channels_impl'))[0]
    expect(args.indexOf('-a')).toBeGreaterThan(planOf(args).at + 1)
    expect(args.indexOf('-a')).toBeLessThan(channels.at)
  })
})

class FakeChild extends EventEmitter {
  pid = 5150
  stdout = new PassThrough()
  stderr = new PassThrough()
  kill(): boolean {
    return true
  }
}

type SpawnImpl = NonNullable<SpawnExecutorOptions['spawnImpl']>

function fakeSpawn(child: FakeChild): SpawnImpl {
  return ((_command: string, _args: readonly string[], _options: SpawnOptions): ChildProcess =>
    child as unknown as ChildProcess) as unknown as SpawnImpl
}

async function settle(child: FakeChild, stdout: string): Promise<void> {
  child.stdout.write(stdout)
  await new Promise((resolve) => setImmediate(resolve))
  child.emit('close', 0, null)
}

const LF = String.fromCharCode(10)
const METRICS = { foreground_px: 120, coverage: 0.25, n_components: 2, bbox: [4, 5, 20, 24] }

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

/** 全齐的 depth 回执 → passes verdict=pass（与 channels 的 degraded 故意不同）。 */
function passMarker(summary?: string): string {
  return (
    'PASSES ' +
    JSON.stringify({
      ok: true,
      frame: 1,
      summary,
      passes: [{ name: 'depth', status: 'ok', manifest: manifest(), reason: null }],
    }) +
    LF
  )
}

/** ink 缺对象 → channels verdict=degraded（平铺在 parsed 上的那三键）。 */
function channelsMarker(): string {
  return (
    'CHANNELS ' +
    JSON.stringify({
      ok: true,
      frame: 1,
      channels: [
        { name: 'render', status: 'ok', path: 'D:/out/frame_0001.png', metrics: METRICS },
        { name: 'ink', status: 'skipped', reason: 'no_ink_object' },
      ],
      ink_objects: [],
    }) +
    LF
  )
}

describe('#15 PR2a spawn-executor：parsed.passes 嵌成对象', () => {
  it('channels 的 verdict/evidence/repro 留在顶层，passes 回执只出现在 parsed.passes', async () => {
    const file = blendFile()
    const child = new FakeChild()
    const executor = new SpawnJobExecutor({ blenderExe: 'blender', spawnImpl: fakeSpawn(child) })
    const handle = executor.start(
      renderJob(
        { file, frames: [1, 1], channels: ['render', 'ink'], passes: ['depth'] },
        'job-nest',
      ),
    )
    await settle(child, channelsMarker() + passMarker())
    const result = await handle.done
    const parsed = result.parsed as PostBody
    // 平铺的那三键还是 channels 的（被 pass 回执覆盖就是撞键）。
    expect(parsed.verdict).toBe('degraded')
    expect((parsed.evidence as PostBody).skipped).toEqual(['ink'])
    expect(String(parsed.repro)).toContain('channels=')
    expect(String(parsed.repro)).not.toContain('passes=')
    // pass 回执整份在 parsed.passes 里，自带 verdict/evidence/repro。
    const passes = parsed.passes as PostBody
    expect(passes).toBeTypeOf('object')
    expect(passes.verdict).toBe('pass')
    expect((passes.evidence as PostBody).requested).toEqual(['depth'])
    expect((passes.evidence as PostBody).skipped).toBeUndefined()
    expect(String(passes.repro)).toContain('passes=')
    // 顶层键就是 channels 平铺出来的那几个 + 一个 passes：没有任何 pass 字段被摊平上来。
    expect(Object.keys(parsed).sort()).toEqual([
      'channels',
      'evidence',
      'passes',
      'repro',
      'verdict',
    ])
  })

  it('请求了 passes 但进程没回 PASSES 标记 → parsed.passes.verdict=degraded（不是静默通过）', async () => {
    const file = blendFile()
    const child = new FakeChild()
    const executor = new SpawnJobExecutor({ blenderExe: 'blender', spawnImpl: fakeSpawn(child) })
    const handle = executor.start(
      renderJob({ file, frames: [1, 1], passes: ['depth'] }, 'job-degraded'),
    )
    await settle(child, 'Saved: frame_0001.png' + LF)
    const result = await handle.done
    const parsed = result.parsed as PostBody
    const passes = parsed.passes as PostBody
    expect(passes.verdict).toBe('degraded')
    expect((passes.evidence as PostBody).passes_receipt).toBe('missing')
    expect((passes.evidence as PostBody).missing).toEqual(['depth'])
    expect(parsed.verdict).toBeUndefined()
  })

  it('没请求 passes 的旧作业 parsed 仍然 undefined（回执面不加新键）', async () => {
    const file = blendFile()
    const child = new FakeChild()
    const executor = new SpawnJobExecutor({ blenderExe: 'blender', spawnImpl: fakeSpawn(child) })
    const handle = executor.start(renderJob({ file, frames: [1, 1] }, 'job-legacy'))
    await settle(child, 'Saved: frame_0001.png' + LF)
    const result = await handle.done
    expect(result.parsed).toBeUndefined()
  })
})

/** Every fixture has a qualifying mtime, including the other job's files. */
function artifact(outdir: string, ...parts: string[]): string {
  const file = path.join(outdir, ...parts)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'fixture')
  return file
}

async function renderArtifacts(
  outdir: string,
  stdout: string,
  passes = ['depth'],
): Promise<string[]> {
  const child = new FakeChild()
  const executor = new SpawnJobExecutor({
    blenderExe: 'blender',
    now: () => 1,
    tempRoot: tempDir('dsh-passes-inventory-job-'),
    spawnImpl: fakeSpawn(child),
  })
  const handle = executor.start(renderJob({ file: blendFile(), frames: [1, 1], passes, outdir }))
  await settle(child, stdout)
  return (await handle.done).artifacts ?? []
}

describe('#133 render pass artifact ownership', () => {
  it('scans only the receipt capture before traversal limits, keeping unrelated files', async () => {
    const outdir = fs.realpathSync(tempDir('dsh-passes-owned-'))
    const own = artifact(outdir, 'passes', 'capture-mine0001', 'depth_0001.npy')
    const summary = artifact(outdir, 'passes', 'capture-mine0001', 'passes-manifest.json')
    fs.utimesSync(own, 0, 0) // Coarse clocks don't override proven capture ownership.
    const legacy = artifact(outdir, 'passes', 'depth_0001.npy')
    const latest = artifact(outdir, 'passes', 'passes-manifest.json')
    for (let i = 0; i < 120; i++) artifact(outdir, 'passes', 'capture-foreign1', 'pass-' + i)
    const beauty = artifact(outdir, 'frame_0001.png')
    const custom = artifact(outdir, 'custom', 'passes', 'user-file.txt')

    expect((await renderArtifacts(outdir, passMarker(summary))).sort()).toEqual(
      [own, summary, beauty, custom].sort(),
    )
    expect(fs.existsSync(legacy)).toBe(true)
    expect(fs.existsSync(latest)).toBe(true)
  })

  it('keeps raw diagnostics on disk without listing them as render attachments', async () => {
    const outdir = fs.realpathSync(tempDir('dsh-passes-raw-'))
    const capture = path.join(outdir, 'passes', 'capture-mine0001')
    const summary = artifact(capture, 'passes-manifest.json')
    const corrupt = artifact(capture, 'raw', 'depth_0001.exr')
    for (let i = 0; i < 120; i++) artifact(capture, 'raw', 'extra-' + i + '.exr')
    const pixels = artifact(capture, 'depth_0002.npy')
    const sidecar = artifact(capture, 'depth_0002.json')
    const otherRaw = artifact(outdir, 'custom', 'raw', 'user-file.exr')

    expect((await renderArtifacts(outdir, passMarker(summary))).sort()).toEqual(
      [summary, pixels, sidecar, otherRaw].sort(),
    )
    expect(fs.readFileSync(corrupt, 'utf8')).toBe('fixture')
  })

  it('never backfills attachments from the shared pass tree without an owned summary', async () => {
    const outdir = fs.realpathSync(tempDir('dsh-passes-unclaimed-'))
    const unrelated = tempDir('dsh-passes-other-')
    const beauty = artifact(outdir, 'frame_0001.png')
    const sibling = artifact(outdir, 'passes', 'capture-sibling1', 'passes-manifest.json')
    const latest = artifact(outdir, 'passes', 'passes-manifest.json')
    const foreign = artifact(unrelated, 'passes', 'capture-foreign1', 'passes-manifest.json')
    for (const marker of [
      '', // old process crashed or gave no receipt
      passMarker(), // older truthful receipts may not include a summary
      passMarker(latest), // mutable compatibility index is not capture evidence
      passMarker(foreign),
      passMarker(path.relative(process.cwd(), sibling)),
    ]) {
      expect(await renderArtifacts(outdir, marker)).toEqual([beauty])
    }
    expect(await renderArtifacts(outdir, '', [])).toEqual([beauty])
  })

  it('ignores redirected capture directories and never follows links under an owned capture', async () => {
    const outdir = fs.realpathSync(tempDir('dsh-passes-redirect-'))
    const unrelated = tempDir('dsh-passes-outside-')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const beauty = artifact(outdir, 'frame_0001.png')
    const externalSummary = artifact(unrelated, 'passes-manifest.json')
    const target = path.dirname(externalSummary)
    const summary = artifact(outdir, 'passes', 'capture-mine0001', 'passes-manifest.json')
    const redirected = path.join(outdir, 'passes', 'capture-redir001')
    fs.symlinkSync(target, redirected, linkType)
    fs.symlinkSync(target, path.join(path.dirname(summary), 'redirected-data'), linkType)

    expect(
      await renderArtifacts(outdir, passMarker(path.join(redirected, 'passes-manifest.json'))),
    ).toEqual([beauty])
    expect((await renderArtifacts(outdir, passMarker(summary))).sort()).toEqual(
      [summary, beauty].sort(),
    )
    if (process.platform !== 'win32') {
      const linkedSummary = path.join(outdir, 'passes', 'capture-link0001', 'passes-manifest.json')
      fs.mkdirSync(path.dirname(linkedSummary))
      fs.symlinkSync(externalSummary, linkedSummary)
      expect(await renderArtifacts(outdir, passMarker(linkedSummary))).toEqual([beauty])
    }
  })
})

function cap(over: Partial<QueueCapacity> = {}): QueueCapacity {
  return { ...DEFAULT_CAPACITY, ...over }
}

const BASE_MS = 1_700_000_000_000

function queueJob(over: { id: string; kind?: JobKind; state?: JobState; at: number }): JobRecord {
  const kind = over.kind ?? 'render'
  const state = over.state ?? 'queued'
  const active = state === 'assigned' || state === 'running'
  return {
    id: over.id,
    kind,
    params: { kind, file: over.id + '.blend' },
    state,
    priority: 0,
    slot: active ? (kind === 'render' ? 'gpu' : 'cpu') : null,
    owner: { hostId: 'h', dshSessionId: 'd', agentId: 'a' },
    createdAt: over.at,
    updatedAt: over.at,
    assignedAt: active ? over.at : null,
    startedAt: state === 'running' ? over.at : null,
    finishedAt: null,
    pid: null,
    decision: null,
    result: null,
    artifacts: [],
    logs: { stdout: '', stderr: '' },
    error: null,
    events: [],
  }
}

function perfOf(pools: boolean): PostBody {
  const jobs = [
    queueJob({ id: 'h1', state: 'running', at: BASE_MS }),
    queueJob({ id: 'h2', at: BASE_MS + 1 }),
    queueJob({ id: 'i1', kind: 'headless', state: 'running', at: BASE_MS + 2 }),
    queueJob({ id: 'i2', kind: 'headless', at: BASE_MS + 3 }),
  ]
  const snap = queueSnapshot(jobs, cap({ gpu: 2, cpu: 2 }), 1, {
    virtualGui: { limit: 1, source: 'virtualGui.maxInstances' },
    headless: { limit: 4, source: 'features.maxHeadlessWorkers' },
  })
  return {
    pending: snap.pending,
    byState: { queued: 2, assigned: 0, running: 2, completed: 0, failed: 0, canceled: 0 },
    lanes: snap.lanes,
    slots: snap.slots,
    ...(pools ? { pools: snap.pools } : {}),
    oldestQueuedAt: BASE_MS,
  }
}

describe('#31 PR2 formatPerf：pools 两个池的读数', () => {
  it('pools 行给出 GUI 池与无头池的 used/limit/available，既有 lanes/reserve 两行不动', () => {
    const text = formatPerf(perfOf(true))
    // 既有两行（tests/unit/js/queue-lanes.test.ts 断言过的那几个片段）一个字都不动。
    expect(text).toContain('heavy queued=1')
    expect(text).toContain('virtual-gui reserved=1')
    expect(text).toContain('headless available=')
    expect(text).toContain('lanes    interactive queued=1')
    // 新增的两个池读数：值与 queueSnapshot 算出的一致。
    expect(text).toContain('pools    virtual-gui used=1/1 available=0')
    // 无头池的 used 是"在跑的作业数"（h1 render + i1 headless 都在跑），与 slots.headless 不同源。
    expect(text).toContain('headless used=2/4 available=2')
  })

  it('池未设上限时 available 画成 unlimited（limit=0 不是"一个都进不去"）', () => {
    // 队列里没有在跑的作业：两个池的 used 都是 0（限额 0 ⇒ 恒 unlimited）。
    const jobs = [queueJob({ id: 'h1', at: BASE_MS })]
    const snap = queueSnapshot(jobs, cap({ gpu: 1, cpu: 1 }), 0)
    const text = formatPerf({
      pending: snap.pending,
      byState: { queued: 0, assigned: 0, running: 1, completed: 0, failed: 0, canceled: 0 },
      lanes: snap.lanes,
      slots: snap.slots,
      pools: snap.pools,
      oldestQueuedAt: BASE_MS,
    })
    expect(text).toContain('pools    virtual-gui used=0/0 available=unlimited')
    expect(text).toContain('headless used=0/0 available=unlimited')
  })

  it('老载荷没有 pools 键时不出 pools 行（增量不改旧文本）', () => {
    const withPools = formatPerf(perfOf(true)).split(LF)
    const withoutPools = formatPerf(perfOf(false)).split(LF)
    expect(withoutPools).toEqual(withPools.filter((line) => !line.startsWith('pools')))
    expect(withoutPools.join(LF)).toContain('virtual-gui reserved=1')
  })
})
