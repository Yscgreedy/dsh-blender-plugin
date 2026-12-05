/** blender_py：在 GUI 会话或热无头 Worker 中执行 Python（target=gui|worker）。 */
import { T } from '../../constants.js'
import type { HostContext } from '../../host/context.js'
import { requireReadySession } from '../shared/session.js'
import { parseTarget } from '../shared/target.js'
import { PY_OUTPUT_SCHEMA } from '../output-schema.js'
import { JSON_OBJECT_OR_STRING, type ToolSpec } from '../spec.js'
import { executePy, executeWorkerPy } from './execute.js'

export const PY_SPEC: ToolSpec = {
  name: 'blender_py',
  effectKey: 'dsh-blender-plugin: py',
  description:
    '【执行 Python】在 GUI 或 Worker 中跑 Python（长任务用 blender_job）。文档见 blender_inspect(topic="py")。',
  parameters: {
    target: { type: 'string', description: 'gui|gui:<id>|worker[:<name>]' },
    code: { type: 'string', description: 'Python 源码' },
    file: { type: 'string', description: '.py/.blend 路径' },
    see: { type: 'boolean', description: '跑完抓帧（默认 true）' },
    max_size: { type: 'integer', description: 'see 像素（默认 560）' },
    force: { type: 'boolean', description: '强发附图' },
    digest: { type: 'boolean', description: 'worker 内容哈希' },
    purge: { type: 'string', description: 'worker 清理模块前缀' },
    timeout_ms: { type: 'integer', description: '超时 ms' },
    write_scope: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: '写作用域',
    },
    checkpoint: { type: 'string', description: 'auto（默认）|off' },
    wait_ms: { type: 'integer', description: '等待 ms（0-5000）' },
  },
  outputSchema: PY_OUTPUT_SCHEMA,
  isConcurrencySafe: false,
  timeoutMs: T.act,
  async run(args, { ctx, port, exec }) {
    const targetRes = parseTarget(args.target, ['gui', 'worker'])
    if (!targetRes.ok) return targetRes.failure
    if (targetRes.target.kind === 'worker') {
      return executeWorkerPy(ctx, port, args, targetRes.target.session, exec)
    }
    const instanceId = targetRes.target.kind === 'gui' ? targetRes.target.instanceId : undefined
    const ready = await requireReadySession(port, undefined, instanceId)
    if (!ready.ok) return ready.failure
    return executePy(ctx as HostContext, port, args, ready.session)
  },
}
