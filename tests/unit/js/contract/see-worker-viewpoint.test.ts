import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as plugin from '../../../../src/index'
import { createFakeContext, type CapturedTool } from '../../../helpers/fake-context'
import { startFakeBackend } from '../../../helpers/fake-backend.mjs'

/**
 * blender_see target=worker 的视角契约（issue #17 / Case 05）。
 *
 * 两条现场反馈都发生在 worker 通道：
 *  1. shading="material" 被原样透传，worker 里 == "MATERIAL" 判定不中 → Workbench SINGLE 灰模；
 *  2. viewpoint=camera 根本没进 worker spec，于是"相机视角"拿到了广角图且没有任何提示。
 */
let backend: Awaited<ReturnType<typeof startFakeBackend>>
let fake: ReturnType<typeof createFakeContext>
let tools: CapturedTool[]

function tool(name: string): CapturedTool {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error('missing tool ' + name)
  return t
}

async function run(name: string, args: unknown): Promise<any> {
  return await (tool(name).execute as any)(args, {})
}

function workerSpecsSince(mark: number): any[] {
  return backend.requests
    .slice(mark)
    .filter((r: any) => r.path === '/worker')
    .map((r: any) => r.body)
}

function jsonBody(payload: unknown) {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(payload)),
  }
}

beforeAll(async () => {
  backend = await startFakeBackend()
  fake = createFakeContext()
  const attachments = {
    imageLimits: { mediaTypes: ['image/png'] },
    async saveImage({ data, name }: { data: Uint8Array; name: string }) {
      return {
        attachmentId: 'att-' + name,
        mediaType: 'image/png',
        bytes: data.length,
        width: 1,
        height: 1,
        name,
      }
    },
  }
  fake.ctx.get = ((name: string) => (name === 'attachments' ? attachments : undefined)) as any
  plugin.apply(fake.ctx, { autoStart: false, tui: false, port: backend.port })
  tools = fake.tools
})

afterAll(async () => {
  fake.dispose()
  await backend.close()
})

describe('blender_see worker viewpoint contract', () => {
  it('passes viewpoint + camera through to the /worker see spec', async () => {
    const mark = backend.requests.length
    const out = await run('blender_see', {
      target: 'worker:w1',
      mode: 'frame',
      viewpoint: 'camera',
      camera: 'Cam_hero',
      max_size: 1024,
    })
    expect(out.image).toBeTruthy()
    const specs = workerSpecsSince(mark)
    expect(specs).toHaveLength(1)
    expect(specs[0]).toMatchObject({ op: 'see', name: 'w1' })
    expect(specs[0].spec).toMatchObject({ viewpoint: 'camera', camera: 'Cam_hero' })
  })

  it('normalizes material shading to the documented upper-case enum before the worker sees it', async () => {
    const mark = backend.requests.length
    await run('blender_see', { target: 'worker:w2', shading: 'material' })
    expect(workerSpecsSince(mark)[0]?.spec).toMatchObject({ shading: 'MATERIAL' })
  })

  it('rejects an unknown shading on the worker channel without calling /worker', async () => {
    const mark = backend.requests.length
    const out = await run('blender_see', { target: 'worker:w3', shading: 'cute' })
    expect(out.envelope?.error?.code).toBe('invalid_params')
    expect(workerSpecsSince(mark)).toHaveLength(0)
  })

  it('surfaces a missing scene camera as a structured error instead of a wide frame', async () => {
    backend.setHandler('POST /worker', () =>
      jsonBody({
        ok: true,
        op: 'see',
        result: {
          ok: false,
          mode: 'workbench-offscreen',
          viewpoint: 'camera',
          code: 'see_camera_missing',
          error: 'see_camera_missing: 场景没有相机（sc.camera 为空）',
          fix: '场景里建一台相机，或改用 viewpoint=viewport / viewpoint=custom',
        },
      }),
    )
    try {
      const out = await run('blender_see', { target: 'worker:w4', viewpoint: 'camera' })
      expect(out.image).toBeUndefined()
      expect(out.envelope?.error?.code).toBe('see_camera_missing')
      expect(out.text).toContain('场景没有相机')
    } finally {
      backend.setHandler('POST /worker')
    }
  })

  it('still routes sequences to watch and keeps shading normalized there', async () => {
    const mark = backend.requests.length
    await run('blender_see', {
      target: 'worker:w5',
      mode: 'sequence',
      seconds: 1,
      fps: 4,
      shading: 'material',
    })
    expect(workerSpecsSince(mark)[0]).toMatchObject({ op: 'watch' })
    expect(workerSpecsSince(mark)[0]?.spec).toMatchObject({ shading: 'MATERIAL' })
  })
})
