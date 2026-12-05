/** blender_tx：独立的场景检查点与回滚写工具（isConcurrencySafe: false）。 */
import { T } from '../../constants.js'
import { TX_OUTPUT_SCHEMA } from '../output-schema.js'
import type { ToolSpec } from '../spec.js'
import { executeTx } from './execute.js'

export const TX_SPEC: ToolSpec = {
  name: 'blender_tx',
  effectKey: 'dsh-blender-plugin: tx',
  description:
    '【事务/回滚】场景快照与对象标记回滚（写操作）。文档见 blender_inspect(topic="tx")。',
  parameters: {
    op: { type: 'string', description: 'checkpoint|rollback|list|prune|mark|revert|marks|drop' },
    target: { type: 'string', description: 'gui|gui:<id>|worker[:<name>]' },
    label: { type: 'string', description: '快照/mark 名' },
    note: { type: 'string', description: '备注' },
    objects: { type: 'string', description: '对象列表' },
    scope: { type: 'string', description: '作用域' },
    keep: { type: 'integer', description: '保留数' },
    into: { type: 'string', description: 'auto|snapshot|original' },
    backup: { type: 'boolean', description: '恢复前备份' },
    outdir: { type: 'string', description: '快照目录' },
    force: { type: 'boolean', description: '强占写锁' },
  },
  outputSchema: TX_OUTPUT_SCHEMA,
  isConcurrencySafe: false,
  timeoutMs: T.txn,
  async run(args, { ctx, port, exec }) {
    return executeTx(ctx, port, args, exec)
  },
}
