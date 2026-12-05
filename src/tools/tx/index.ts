/** blender_tx：独立的场景检查点与回滚写工具（isConcurrencySafe: false）。 */
import { T } from '../../constants.js'
import type { ToolSpec } from '../spec.js'
import { executeTx } from './execute.js'

export const TX_SPEC: ToolSpec = {
  name: 'blender_tx',
  effectKey: 'dsh-blender-plugin: tx',
  description:
    '【事务 / 检查点 / 回滚】统一管理 GUI 与 Worker 的场景快照和对象级标记回滚（写操作，需 exclusive）。' +
    'op=checkpoint（别名 snapshot）存快照，op=rollback（别名 restore）恢复，op=list（别名 checkpoints）列清单，' +
    'GUI 还支持 prune/mark/revert/marks/drop。通过 target=gui | gui:<id> | worker | worker:<name> 指定目标。',
  parameters: {
    op: {
      type: 'string',
      description:
        'checkpoint | rollback | list | prune | mark | revert | marks | drop | help（默认 list；兼容 snapshot/restore/checkpoints）',
    },
    target: {
      type: 'string',
      description: '目标：gui（默认）| gui:<instance_id> | worker | worker:<name>',
    },
    label: { type: 'string', description: '快照或 mark 名称（rollback/revert 可传 last）' },
    note: { type: 'string', description: 'checkpoint 备注' },
    objects: { type: 'string', description: 'mark 限定的对象列表（英文逗号分隔）' },
    scope: {
      type: 'string',
      description: '局部快照作用域（预留：exclusive | collection:<名> | object:<名>）',
    },
    keep: { type: 'integer', description: 'prune：保留最近 N 个快照' },
    into: { type: 'string', description: 'rollback（GUI）：auto | snapshot | original' },
    backup: { type: 'boolean', description: 'rollback（GUI）：恢复前是否留 pre_restore 备份' },
    outdir: { type: 'string', description: 'checkpoint/list（worker）：快照输出目录' },
    force: { type: 'boolean', description: '强制覆盖或抢占写锁' },
  },
  isConcurrencySafe: false,
  timeoutMs: T.txn,
  async run(args, { ctx, port, exec }) {
    return executeTx(ctx, port, args, exec)
  },
}
