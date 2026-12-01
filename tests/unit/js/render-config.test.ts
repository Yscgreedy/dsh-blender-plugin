import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  RENDER_CONFIG_VERSION,
  buildRenderConfig,
  legacyRenderOutput,
  renderConfigModulePath,
  renderConfigPayload,
  renderConfigPrelude,
} from '../../../runtime/execution/render-config.js'

/**
 * issue #19（抽取阶段）：render 参数从「多跳字符串拼接」收成一个结构化 JSON payload。
 *
 * 这里的断言分三类：
 *   1. 归一化与旧 prelude 逐条一致（含 output 尾分隔符、camera 三态、samples 截断）；
 *   2. 序列化/反序列化往返（TS 对象 → JSON 文本 → Python dict 后字段一致）；
 *   3. 前导里只有一次 decode + 一次 apply 调用，**没有任何失败显性化代码**（那是后续切片）。
 */
const PY = process.env.PYTHON || 'python'

describe('#19 render config: one structured payload (extraction)', () => {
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

  it('归一化口径与旧 prelude 一致（device/samples/engine/camera）', () => {
    expect(
      buildRenderConfig({
        engine: '  BLENDER_EEVEE_NEXT  ',
        resolution: [16, 9],
        samples: '64.9',
        device: 'GPU',
        compute_device_type: 'optix',
        format: 'PNG',
        output: '/tmp/out/',
        camera: 'Cam',
      }),
    ).toEqual({
      version: RENDER_CONFIG_VERSION,
      // 旧 prelude 用 asString 原样写入（不 trim）：这里保持同样的怪癖。
      engine: '  BLENDER_EEVEE_NEXT  ',
      engine_requested: true,
      resolution: [16, 9],
      samples: 64,
      device: 'gpu',
      compute_device_type: 'OPTIX',
      format: 'PNG',
      output: '/tmp/out/',
      camera: 'Cam',
    })
    expect(buildRenderConfig({ samples: 0 }).samples).toBe(1)
    expect(buildRenderConfig({ samples: 'abc' }).samples).toBe(1)
    expect(buildRenderConfig({ device: 'sometimes' }).device).toBe('auto')
    expect(buildRenderConfig({ resolution: [8] }).resolution).toBe(null)
    expect(buildRenderConfig({ camera: true }).camera).toBe(true)
    expect(buildRenderConfig({ camera: null }).camera).toBe('')
  })

  it('output 的尾分隔符规则与旧 job-args 逐条一致（回归 #38 的 output 命名）', () => {
    const cases: Array<[string, string]> = [
      ['/tmp/out/', '/tmp/out/'],
      ['/tmp/out', '/tmp/out' + path.sep],
      ['/tmp/out\\', '/tmp/out\\'],
      ['/tmp/f_####', '/tmp/f_####'],
      ['out/frame.png', 'out/frame.png' + path.sep],
    ]
    for (const [input, expected] of cases) expect(legacyRenderOutput(input), input).toBe(expected)
    expect(legacyRenderOutput('')).toBe(null)
    expect(legacyRenderOutput(undefined)).toBe(null)
  })

  it('payload 往返：TS 对象 → JSON 文本 → Python dict 后字段一致', () => {
    const config = buildRenderConfig({
      engine: 'CYCLES',
      resolution: [32, 18],
      samples: 8,
      device: 'cpu',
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
      },
    )
    expect(decode.status, decode.stderr).toBe(0)
    expect(JSON.parse(decode.stdout)).toEqual(JSON.parse(payload))
  })

  it('prelude 只注入一个 payload + 一次 apply 调用，且没有失败显性化代码', () => {
    const prelude = renderConfigPrelude(buildRenderConfig({ resolution: [8, 8], samples: 4 }))
    const match = prelude.match(/_dsh_render_config = _dsh_rcjson\.loads\((".*")\)/)
    expect(match).not.toBe(null)
    expect(JSON.parse(JSON.parse((match as RegExpMatchArray)[1]) as string)).toEqual(
      buildRenderConfig({ resolution: [8, 8], samples: 4 }),
    )
    expect(prelude.match(/json\.loads\(/g) ?? []).toHaveLength(1)
    expect(prelude).toContain('config_impl')
    expect(prelude).toContain('apply.py')
    expect(renderConfigModulePath().endsWith('apply.py')).toBe(true)
    expect(prelude).toContain('"apply_render_config"](')
    // 抽取阶段不许带 fail-closed 语义（19b 才加）。
    expect(prelude).not.toContain('DSH_RENDER_ERROR')
    expect(prelude).not.toContain('_exit(')
    expect(prelude).not.toContain('--python-exit-code')
  })
})
