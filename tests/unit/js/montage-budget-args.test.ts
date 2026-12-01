/**
 * 拼图（montage）的面积闸预算：两条派发入口都必须把 CFG.image.maxPixels 带进 python 侧。
 *
 * 为什么单测盯这一层：python 侧只认 max_px / DSH_BLENDER_IMAGE_MAX_PX，配置**文件**里写的
 * image.maxPixels 传不进 Blender 进程（plan 走 addon 的 execute_code，本地车道走 headless
 * 作业的参数）。派发层不注入，产线就按 runtime/py/render/montage_impl/budget.py 的内置默认值
 * 出图 —— 用户换 profile 等于没换，供应商二次缩放照旧吃掉小格细节（见 runtime/config-image.ts）。
 *
 * 两组：
 *   A. 本地无 GUI 车道：buildLocalOpJob 生成的作业脚本里那份 op_args；
 *   B. plan 通道：handleMontage 生成的脚本文本（经 routeMainPlanOps，走真实路由表）。
 * 两条入口各有一条"显式 max_px 不被覆盖"的用例 —— 覆盖是产品行为，不是实现细节。
 */
import { describe, expect, it, vi } from 'vitest'
import { CFG } from '../../../runtime/config.js'
import type { PlanCallDeps } from '../../../runtime/core/dispatcher/index.js'
import {
  buildMontagePrelude,
  routeMainPlanOps,
} from '../../../runtime/core/dispatcher/plan-call.js'
import { buildLocalOpJob } from '../../../runtime/execution/local-op/index.js'

/** 车道脚本里内联的那份 op_args：从 `_dsh_lo_args = _dsh_lo_json.loads("<json>")` 反解出来。 */
function jobOpArgs(script: string): Record<string, unknown> {
  const line = script
    .split(/\r?\n/)
    .find((row) => row.startsWith('_dsh_lo_args = _dsh_lo_json.loads('))
  if (!line)
    throw new Error('作业脚本里没有 _dsh_lo_args 行（车道脚本形状变了？）：' + script.slice(0, 120))
  const literal = line.slice(line.indexOf('.loads(') + '.loads('.length).replace(/\)\s*$/, '')
  // 两层：外层是 python 里的 JS/JSON 字符串字面量，内层才是 op_args 本体
  return JSON.parse(JSON.parse(literal)) as Record<string, unknown>
}

/** plan 脚本里内联的那份 payload：从 `P = _json.loads("<json>")` 反解出来。 */
function planPayloadOf(code: string): Record<string, unknown> {
  const line = code.split(/\r?\n/).find((row) => row.startsWith('P = _json.loads('))
  if (!line) throw new Error('脚本里没有 P = _json.loads(...) 行：' + code.slice(0, 120))
  const literal = line
    .slice(line.indexOf('_json.loads(') + '_json.loads('.length)
    .replace(/\)\s*$/, '')
  return JSON.parse(JSON.parse(literal)) as Record<string, unknown>
}

/** plan 通道的最小依赖：只要 addon.send 把生成的脚本留下，ensure 一律当已就绪。 */
function makePlanDeps() {
  const codes: string[] = []
  const deps = {
    SESSION_NAME: 'unit-test',
    addon: {
      send: vi.fn(async (_cmd: string, payload: { code: string }) => {
        codes.push(payload.code)
        return { result: 'LOOP {"ok":true}' }
      }),
    },
    // 35 个 ensureXxx 这里只关心"已经就绪"：用 Proxy 兜住，新增 family 不必改这个 stub
    ensure: new Proxy({}, { get: () => async () => undefined }),
    jobStart: vi.fn(() => ({ id: 'j1' })),
    readModuleSource: vi.fn(() => ''),
    preloadChunk: vi.fn((name: string) => '# preload ' + name),
  } as unknown as PlanCallDeps
  return { deps, codes }
}

/** 跑一条 plan op，返回 addon 侧收到的脚本（正常只有一次 execute_code）。 */
async function planCode(op: string, payload: Record<string, unknown>): Promise<string> {
  const { deps, codes } = makePlanDeps()
  const decision = await routeMainPlanOps(deps, op, payload)
  expect(decision.matched, op + ' 必须命中 plan 路由').toBe(true)
  if (decision.matched) await decision.result
  expect(codes, op + ' 应当只发一次 execute_code').toHaveLength(1)
  return codes[0]
}

const MAX_PX = CFG.image.maxPixels

describe('本地无 GUI 车道：montage 的 op_args 自动带 max_px', () => {
  it('没给 max_px 时注入 CFG.image.maxPixels，其余参数原样保留', () => {
    const built = buildLocalOpJob({
      catalog_op: 'montage',
      file: 'x.blend',
      op_args: { paths: ['a.png'], out: 'o.png' },
    })
    expect(built.mode).toBe('montage')
    const args = jobOpArgs(built.script)
    expect(args.max_px).toBe(MAX_PX)
    expect(args).toMatchObject({ paths: ['a.png'], out: 'o.png' })
    // 保留键照旧剔除：file/dry_run 不进 op 的 kwargs
    expect(args).not.toHaveProperty('file')
    expect(args).not.toHaveProperty('dry_run')
  })

  it('保留键剔除与预算注入同时成立', () => {
    const built = buildLocalOpJob({
      catalog_op: 'montage',
      file: 'x.blend',
      op_args: { file: 'other.blend', dry_run: true, paths: ['a.png'] },
    })
    const args = jobOpArgs(built.script)
    expect(args).not.toHaveProperty('dry_run')
    expect(args.paths).toEqual(['a.png'])
    expect(args.max_px).toBe(MAX_PX)
  })

  it('非 montage 的本地 op 不注入 max_px（预算只属于拼图）', () => {
    const built = buildLocalOpJob({
      catalog_op: 'audit_mesh',
      file: 'x.blend',
      op_args: { top: 5 },
    })
    expect(jobOpArgs(built.script)).not.toHaveProperty('max_px')
  })

  it('显式 max_px 不被覆盖', () => {
    const built = buildLocalOpJob({
      catalog_op: 'montage',
      file: 'x.blend',
      op_args: { paths: ['a.png'], out: 'o.png', max_px: 12345 },
    })
    expect(jobOpArgs(built.script).max_px).toBe(12345)
  })
})

describe('plan 通道：handleMontage 生成的脚本补 max_px 默认值', () => {
  it('buildMontagePrelude 用 setdefault（调用方给了就不覆盖）且只认 op 名 montage', () => {
    const line = buildMontagePrelude(12345)
    expect(line).toContain('P.setdefault("max_px", 12345)')
    expect(line).toContain('N == "montage"')
    expect(line).not.toContain('P["max_px"] =')
  })

  it('montage 的脚本按 CFG.image.maxPixels 注入，位置在 P 归一化之后、A[N](**P) 之前', async () => {
    const code = await planCode('montage', { paths: ['a.png'], out: 'o.png' })
    const at = code.indexOf('P.setdefault("max_px", ' + String(MAX_PX) + ')')
    expect(at, '生成的调用里没有预算注入行').toBeGreaterThan(-1)
    // 顺序是契约：先归一化（files→paths），再补预算，最后才调 A[N]
    expect(at).toBeGreaterThan(code.indexOf('P["paths"] = P["files"]'))
    expect(at).toBeLessThan(code.indexOf('R = A[N](**P)'))
    expect(code).not.toMatch(/P\["max_px"\]\s*=/)
  })

  it('显式 max_px 原样进 payload，注入行仍是 setdefault', async () => {
    const code = await planCode('montage', { paths: ['a.png'], max_px: 12345 })
    expect(planPayloadOf(code).max_px).toBe(12345)
    expect(planPayloadOf(code).paths).toEqual(['a.png'])
    expect(code).toContain('P.setdefault("max_px", ' + String(MAX_PX) + ')')
    expect(code).not.toMatch(/P\["max_px"\]\s*=/)
  })

  it('montage_help 的 payload 不带预算键，注入行也带 N == "montage" 守卫', async () => {
    const code = await planCode('montage_help', {})
    expect(code).toContain('N = "help"')
    // 守卫写在脚本里（不是按 op 拼不同脚本）：help 这一路 N != "montage"，永远走不到 setdefault
    expect(code).toContain('if N == "montage" and isinstance(P, dict): P.setdefault("max_px"')
    expect(planPayloadOf(code)).not.toHaveProperty('max_px')
  })
})
