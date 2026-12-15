import { describe, expect, it } from 'vitest'
import { workerSeeRequest } from '../../../src/tools/see/execute.js'

/** Narrow a worker request expectation: a plan failure means the spec was never built. */
function ok(args: Record<string, unknown>) {
  const req = workerSeeRequest(args)
  if ('envelope' in req) throw new Error('expected a worker request, got failure: ' + req.text)
  return req
}

function failure(args: Record<string, unknown>) {
  const req = workerSeeRequest(args)
  if (!('envelope' in req)) throw new Error('expected a failure, got a worker request')
  return { req, err: (req.envelope as any).error }
}

describe('blender_see worker spec routing (viewpoint + shading)', () => {
  it('forwards viewpoint + camera so the worker renders the scene camera', () => {
    const req = ok({
      target: 'worker:w1',
      mode: 'frame',
      viewpoint: 'camera',
      camera: 'Cam_hero',
      max_size: 1024,
    })
    expect(req.op).toBe('see')
    expect(req.spec).toMatchObject({
      viewpoint: 'camera',
      camera: 'Cam_hero',
      width: 1024,
    })
  })

  it('keeps the legacy viewport spec when no viewpoint is given', () => {
    const req = ok({ target: 'worker:w1', shading: 'solid', lens: 35 })
    expect(req.spec.viewpoint).toBe('viewport')
    expect(req.spec.camera).toBeUndefined()
    expect(req.spec.lens).toBe(35)
  })

  it('infers custom from from/look_at like the GUI channel does', () => {
    const req = ok({ from: '7,-7,5', look_at: '0,0,1' })
    expect(req.spec.viewpoint).toBe('custom')
    expect(req.spec.from).toBe('7,-7,5')
    expect(req.spec.look_at).toBe('0,0,1')
  })

  it('normalizes lowercase shading instead of letting the worker fall back to SINGLE', () => {
    // 现场 bug：worker 判 spec.get("shading") == "MATERIAL"，传 "material" 只能是灰模
    expect(ok({ shading: 'material' }).spec.shading).toBe('MATERIAL')
    expect(ok({ framing: { shading: 'Material' } }).spec.shading).toBe('MATERIAL')
    expect(ok({ shading: 'wireframe' }).spec.shading).toBe('WIREFRAME')
    expect(ok({ shading: 'RENDERED' }).spec.shading).toBe('RENDERED')
  })

  it('rejects an unknown shading value with invalid_params instead of guessing', () => {
    const { req, err } = failure({ shading: 'cute' })
    expect(err.code).toBe('invalid_params')
    expect(req.text).toContain('cute')
    expect(req.text).toContain('MATERIAL')
  })

  it('routes sequence to watch and still normalizes shading', () => {
    const req = ok({ mode: 'sequence', seconds: 1, fps: 4, shading: 'material' })
    expect(req.op).toBe('watch')
    expect(req.spec.shading).toBe('MATERIAL')
  })

  it('rejects camera viewpoint for sequences and unknown viewpoints', () => {
    expect(failure({ mode: 'sequence', viewpoint: 'camera' }).err.code).toBe('invalid_params')
    expect(failure({ mode: 'sequence', viewpoint: 'camera' }).req.text).toContain(
      'sequence 只支持 viewpoint=viewport 或 custom',
    )
    const bad = failure({ viewpoint: 'top' })
    expect(bad.err.code).toBe('invalid_params')
    expect(bad.req.text).toContain('top')
  })

  it('does not silently ignore camera params on viewport/custom nor vectors on camera', () => {
    // camera= 落在非 camera 视角上：旧行为是静默丢弃 → 出一张广角图
    const stray = failure({ camera: 'Cam_hero' })
    expect(stray.err.code).toBe('invalid_params')
    expect(stray.req.text).toContain('viewpoint=camera')
    const vectors = failure({ viewpoint: 'camera', from: '1,2,3' })
    expect(vectors.err.code).toBe('invalid_params')
    expect(vectors.req.text).toContain('from')
    const full = failure({ viewpoint: 'camera', full: true })
    expect(full.err.code).toBe('invalid_params')
  })
})
