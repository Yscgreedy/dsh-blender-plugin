import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  RENDER_CONFIG_VERSION,
  RenderConfigError,
  buildRenderConfig,
  legacyRenderOutput,
  renderConfigModulePath,
  renderConfigPayload,
  renderConfigPrelude,
} from '../../../runtime/execution/render-config.js'
import { COMPUTE_DEVICE_TYPES } from '../../../runtime/execution/render-device.js'
import { runHelp } from '../../../src/tools/run/presenter.js'

/**
 * issue #19（失败显性化阶段）：
 *   · 非法参数在起进程之前 fail-closed（结构化错误码 + 失败字段）；
 *   · compute_device_type=NONE 四层同口径（TS 白名单 / 校验 / Python / presenter 文案）；
 *   · 序列化往返（TS 对象 → JSON 文本 → Python dict）不变。
 */
const PY = process.env.PYTHON || 'python'

describe('#19b render config: strict validation and fail-closed', () => {
  it('默认值给出稳定结构（没有参数就是空配置，不猜引擎）', () => {
    expect(buildRenderConfig({})).toEqual({
      version: RENDER_CONFIG_VERSION,
      engine: null,
      engine_requested: false,
      resolution: null,
      samples: null,
      device: 'auto',
      compute_device_type: '',
      format: null,
      output: null,
      camera: null,
    })
  })

  it('合法参数规范化（trim / 大小写 / 数字字符串）', () => {
    expect(
      buildRenderConfig({
        engine: '  BLENDER_EEVEE_NEXT  ',
        resolution: ['16', 9],
        samples: '64',
        device: 'GPU',
        compute_device_type: 'optix',
        format: ' PNG ',
        output: '/tmp/out/',
        camera: 'Cam',
      }),
    ).toMatchObject({
      engine: 'BLENDER_EEVEE_NEXT',
      engine_requested: true,
      resolution: [16, 9],
      samples: 64,
      device: 'gpu',
      compute_device_type: 'OPTIX',
      format: 'PNG',
      output: '/tmp/out/',
      camera: 'Cam',
    })
    expect(buildRenderConfig({ camera: true }).camera).toBe(true)
  })

  it('非法参数 fail-closed：结构化错误码 + 失败字段（不再悄悄改默认值）', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ resolution: [0, 8] }, 'resolution'],
      [{ resolution: [8] }, 'resolution'],
      [{ resolution: '8x8' }, 'resolution'],
      [{ resolution: [8, 8.5] }, 'resolution'],
      [{ samples: 'abc' }, 'samples'],
      [{ samples: 0 }, 'samples'],
      [{ samples: 2.5 }, 'samples'],
      [{ engine: 5 }, 'engine'],
      [{ device: 'sometimes' }, 'device'],
      [{ device: 5 }, 'device'],
      [{ compute_device_type: 'bogus' }, 'compute_device_type'],
      [{ compute_device_type: {} }, 'compute_device_type'],
      [{ format: {} }, 'format'],
      [{ output: 3 }, 'output'],
      [{ camera: 42 }, 'camera'],
    ]
    for (const [params, field] of cases) {
      let thrown: unknown
      try {
        buildRenderConfig(params)
      } catch (error) {
        thrown = error
      }
      expect(thrown, JSON.stringify(params)).toBeInstanceOf(RenderConfigError)
      const error = thrown as RenderConfigError
      expect(error.code).toBe('render_config_invalid')
      expect(error.field).toBe(field)
      expect(Object.keys(error.evidence)).toContain('field')
    }
  })

  it('compute_device_type=NONE 在四层都合法：白名单 / 校验 / presenter 文案', () => {
    expect(COMPUTE_DEVICE_TYPES).toContain('NONE')
    expect(buildRenderConfig({ compute_device_type: 'NONE' }).compute_device_type).toBe('NONE')
    expect(buildRenderConfig({ compute_device_type: 'none' }).compute_device_type).toBe('NONE')
    expect(runHelp()).toContain('NONE')
  })

  it('output 的尾分隔符规则保持旧语义（回归 output 命名）', () => {
    const cases: Array<[string, string]> = [
      ['/tmp/out/', '/tmp/out/'],
      ['/tmp/out', '/tmp/out' + path.sep],
      ['/tmp/out\\', '/tmp/out\\'],
      ['/tmp/f_####', '/tmp/f_####'],
      ['out/frame.png', 'out/frame.png' + path.sep],
    ]
    for (const [input, expected] of cases) expect(legacyRenderOutput(input), input).toBe(expected)
    expect(legacyRenderOutput('')).toBe(null)
  })

  it('payload 往返：TS 对象 → JSON 文本 → Python dict 后字段一致', () => {
    const config = buildRenderConfig({
      engine: 'CYCLES',
      resolution: [32, 18],
      samples: 8,
      device: 'cpu',
      compute_device_type: 'NONE',
      format: 'JPEG',
      output: '/tmp/o/',
      camera: 'Cam',
    })
    const payload = renderConfigPayload(config)
    const decode = spawnSync(
      PY,
      ['-c', 'import json,sys; json.dump(json.load(sys.stdin), sys.stdout, sort_keys=True)'],
      {
        input: payload,
        encoding: 'utf8',
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      },
    )
    expect(decode.status, decode.stderr).toBe(0)
    expect(JSON.parse(decode.stdout)).toEqual(JSON.parse(payload))
  })

  it('prelude 只有一次 decode + apply，并带结构化失败出口与硬退出', () => {
    const prelude = renderConfigPrelude(buildRenderConfig({ resolution: [8, 8], samples: 4 }))
    const match = prelude.match(/_dsh_render_config = _dsh_rcjson\.loads\((".*")\)/)
    expect(match).not.toBe(null)
    expect(prelude.match(/json\.loads\(/g) ?? []).toHaveLength(1)
    expect(prelude).toContain(renderConfigModulePath().endsWith('apply.py') ? 'apply.py' : '')
    expect(prelude).toContain('"apply_render_config"](')
    expect(prelude).toContain('DSH_RENDER_ERROR')
    expect(prelude).toContain('_dsh_rcos._exit(1)')
    expect(prelude).toContain('render_config_apply_failed')
  })
})
