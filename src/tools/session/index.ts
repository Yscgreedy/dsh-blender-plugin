/** blender_session：GUI / Worker 会话生命周期、所有权、写权限 scope 与 pause。 */
import { T } from '../../constants.js'
import { SESSION_OUTPUT_SCHEMA } from '../output-schema.js'
import { JSON_OBJECT_OR_STRING, type ToolSpec } from '../spec.js'
import { executeSession } from './execute.js'

const ACTIONS = [
  'list',
  'status',
  'doctor',
  'attach',
  'claim',
  'detach',
  'release',
  'grant',
  'revoke',
  'grants',
  'pause',
  'resume',
  'mark_read',
  'lock',
  'unlock',
  'locks',
  'presence',
  'heartbeat',
  'start',
  'stop',
  'restart',
  'reset',
  'relocate',
  'consent_request',
  'consent_status',
  'reload',
  'help',
]

export const SESSION_SPEC: ToolSpec = {
  name: 'blender_session',
  effectKey: 'dsh-blender-plugin: session',
  description:
    '【会话/权限】管理 GUI/Worker 会话、授权、锁与启停。reload 仅限 DSH。文档见 blender_inspect(topic="session")。',
  parameters: {
    action: { type: 'string', required: true, description: ACTIONS.join('|') },
    target: { type: 'string', description: 'gui|gui:<id>|worker[:<name>]' },
    session_id: { type: 'string', description: '会话 id' },
    instance_id: { type: 'string', description: '实例 id' },
    scopes: { type: 'string', description: '写作用域（逗号分隔）' },
    force: { type: 'boolean', description: '强抢/强更' },
    grant: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: 'grant/consent 参数',
    },
    worker: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: 'worker/start 参数',
    },
    options: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: 'lock/reload/诊断选项（reload 仅限 DSH）',
    },
  },
  outputSchema: SESSION_OUTPUT_SCHEMA,
  isConcurrencySafe: true,
  timeoutMs: T.txn,
  async run(args, { ctx, port, exec, sessionControl }) {
    return executeSession(port, args, ctx, exec, sessionControl)
  },
}
