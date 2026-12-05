/** blender_py：在 GUI 会话或热无头 Worker 中执行 Python（target=gui|worker）。 */
import { T } from '../../constants.js'
import type { HostContext } from '../../host/context.js'
import { requireReadySession } from '../shared/session.js'
import { parseTarget } from '../shared/target.js'
import { JSON_OBJECT_OR_STRING, type ToolSpec } from '../spec.js'
import { executePy, executeWorkerPy } from './execute.js'

export const PY_SPEC: ToolSpec = {
  name: 'blender_py',
  effectKey: 'dsh-blender-plugin: py',
  description:
    '【执行 Python】在 ready 的 GUI 会话或热无头 Worker 中跑 Python（target=gui|gui:<id>|worker[:<name>]）。' +
    '无会话直接拒绝，不自动启动 headless；超过 ~1s 的离线重活请用 blender_job(kind=headless)。' +
    'GUI 可选 see=true（默认）跑完抓一帧并默认留 blender_tx 回退点；Worker 支持 digest=true 与 purge。',
  parameters: {
    target: {
      type: 'string',
      description: '目标：gui（默认）| gui:<instance_id> | worker | worker:<name>',
    },
    code: { type: 'string', description: '要执行的 Python 源码（与 .py file 二选一）' },
    file: { type: 'string', description: '要执行的 .py 文件路径（worker 也可传启动 .blend）' },
    see: { type: 'boolean', description: '跑完是否抓当前视口一帧（GUI 默认 true）' },
    max_size: { type: 'integer', description: 'see 的最长边像素，默认 560' },
    force: { type: 'boolean', description: 'see：同画面默认不重复附图，true 强制重发' },
    digest: {
      type: 'boolean',
      description: 'worker：exec 前后算内容哈希（省略 code 时单独返回场景基线 digest）',
    },
    purge: { type: 'string', description: 'worker：exec 前热重载清理的模块前缀（逗号分隔）' },
    timeout_ms: { type: 'integer', description: 'worker：exec 超时毫秒数（默认 120000）' },
    write_scope: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description:
        '写作用域（GUI）：exclusive（默认）| collection:COL | prefix:LGT- | object:uid | aspect:...；须与父 grant 覆盖一致',
    },
    checkpoint: {
      type: 'string',
      description: '执行前是否留 tx 回退点（GUI）：auto（默认，失败只告警）| off',
    },
    wait_ms: {
      type: 'integer',
      description: '等待其它 agent 的 py 跑完的毫秒数（0–5000，默认 0）',
    },
  },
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
