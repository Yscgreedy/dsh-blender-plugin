/** blender_session：GUI / Worker 会话生命周期、所有权、写权限 scope 与 pause。 */
import { T } from '../../constants.js'
import type { ToolSpec } from '../spec.js'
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
    '【会话 / 归属 / 权限】管理 GUI 与 Worker 会话：list/status/doctor 看状态；attach 附着到已打开的 Blender；grant/revoke 授写 scope；pause/resume 仅人类可操作。' +
    'start/stop（及 target=worker[:<name>] 时的 restart/reset/relocate）管理 virtual-gui 或热无头 worker 生命周期。' +
    'lock/unlock/locks：对象/集合协作锁；reload：一步式热更；事务回滚请用独立写工具 blender_tx。',
  parameters: {
    action: { type: 'string', required: true, description: ACTIONS.join(' | ') },
    target: {
      type: 'string',
      description: '目标：gui（默认）| gui:<instance_id> | worker | worker:<name>',
    },
    session_id: {
      type: 'string',
      description:
        '会话 id；status/doctor/presence/grants/heartbeat/detach 可省略（按调用方自己的会话解析）',
    },
    instance_id: { type: 'string', description: 'attach/claim 的实例 id（多实例必填）' },
    kind: { type: 'string', description: 'start 的会话类型，只接受 virtual-gui' },
    wait_ms: {
      type: 'integer',
      description: 'start：等人类批准的最长毫秒（默认 20000，0=不等待，上限 120000）',
    },
    scopes: {
      type: 'string',
      description:
        '写作用域：exclusive | collection:COL | prefix:OBJ_ | object:Cube；多个用英文逗号分隔',
    },
    target_agent_id: {
      type: 'string',
      description: 'grant 的目标 agent id（同 DSH session 内）',
    },
    target_dsh_session_id: { type: 'string', description: 'grant 的目标 DSH session id' },
    target_host_id: { type: 'string', description: 'grant 的目标 host id' },
    grant_id: { type: 'string', description: 'revoke 的 grant id' },
    request_id: {
      type: 'string',
      description: '只读引用：consent_status 回的 request_id（批准/拒绝是人类动作，不在本工具里）',
    },
    ttl_ms: { type: 'integer', description: 'grant 有效期毫秒（默认由 Gateway 决定）' },
    note: { type: 'string', description: 'lock：协作锁备注' },
    file: { type: 'string', description: 'worker：start/restart/relocate 的 .blend 路径' },
    engine: { type: 'string', description: 'worker：start 时的渲染引擎' },
    preload: { type: 'string', description: 'worker：start 时预载模块（逗号分隔）' },
    gpu: { type: 'boolean', description: 'worker：start 时是否启用 GPU' },
    force: {
      type: 'boolean',
      description: 'lease 强抢；reload 强制重组合一次',
    },
    dry_run: { type: 'boolean', description: 'reload：只诊断不动进程（不写 profile、不换 pid）' },
    reason: { type: 'string', description: 'reload：写进 profile 触发注释的原因（单行）' },
    probeFixture: {
      type: 'string',
      description: 'list/doctor：回放诱饵 fixture，回执含 false_positives',
    },
    forceNoAddon: { type: 'boolean', description: 'doctor：模拟无 addon，仍出 39877 证据' },
  },
  isConcurrencySafe: true,
  timeoutMs: T.txn,
  async run(args, { ctx, port, exec }) {
    return executeSession(port, args, ctx, exec)
  },
}
