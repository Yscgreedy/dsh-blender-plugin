/** blender_see：GUI / Worker 视点捕获（viewpoint=viewport|camera|custom，mode=frame|sequence）。 */
import { T } from '../../constants.js'
import type { HostContext } from '../../host/context.js'
import { SEE_OUTPUT_SCHEMA } from '../output-schema.js'
import { resolveSession } from '../shared/session.js'
import { parseTarget } from '../shared/target.js'
import { JSON_OBJECT_OR_STRING, type ToolParamDef, type ToolSpec } from '../spec.js'
import { executeSee, executeWorkerSee } from './execute.js'

function seeParameters(): Record<string, ToolParamDef> {
  return {
    target: { type: 'string', description: 'gui|gui:<id>|worker[:<name>]' },
    mode: { type: 'string', description: 'frame|sequence' },
    camera: { type: 'string', description: '相机名' },
    aspect: { type: 'string', description: '1:1|4:3|16:9' },
    max_size: { type: 'integer', description: '像素档位（默认 1024）' },
    framing: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: '取景/视角参数（from/look_at/fit/roi/lens/shading 等）',
    },
    sequence: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: '序列参数（seconds/fps/frames）',
    },
    force: { type: 'boolean', description: '强发附图' },
  }
}

export const SEE_SPEC: ToolSpec = {
  name: 'blender_see',
  effectKey: 'dsh-blender-plugin: see',
  description: '【看画面】GUI/Worker 视点捕获。文档见 blender_inspect(topic="see")。',
  parameters: seeParameters(),
  outputSchema: SEE_OUTPUT_SCHEMA,
  isConcurrencySafe: true,
  timeoutMs: T.see,
  async run(args, { ctx, port, exec }) {
    const targetRes = parseTarget(args.target, ['gui', 'worker'])
    if (!targetRes.ok) return targetRes.failure
    if (targetRes.target.kind === 'worker') {
      return executeWorkerSee(ctx, port, args, targetRes.target.session, exec)
    }
    const instanceId = targetRes.target.kind === 'gui' ? targetRes.target.instanceId : undefined
    const ref = await resolveSession(port, undefined, instanceId)
    // 保留结构化的 session_required（含 instance 线索），不再重建一个丢失上下文的失败。
    if (!ref.ok) return ref.failure
    return executeSee(ctx as HostContext, port, args, ref.row)
  },
}
