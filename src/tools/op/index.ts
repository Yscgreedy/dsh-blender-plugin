/** blender_op：catalog 算子（plan）+ loop / opt / preset 子面。 */
import { T } from '../../constants.js'
import type { HostContext } from '../../host/context.js'
import { OP_OUTPUT_SCHEMA } from '../output-schema.js'
import { JSON_OBJECT_OR_STRING, type ToolSpec } from '../spec.js'
import { executeOp } from './execute.js'

const ACTIONS = ['plan', 'loop', 'opt', 'preset', 'help']

export const OP_SPEC: ToolSpec = {
  name: 'blender_op',
  effectKey: 'dsh-blender-plugin: op',
  description:
    '【算子】执行 catalog 算子（39 family / 283 op；op=catalog 看目录）及 loop/opt/preset。文档见 blender_inspect(topic="op")。',
  parameters: {
    action: { type: 'string', description: ACTIONS.join('|') },
    op: { type: 'string', description: '算子/子动作名' },
    args: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: '参数 JSON',
    },
    path: { type: 'string', description: '输出路径' },
    instance_id: { type: 'string', description: '实例 id' },
    write_scope: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: '写作用域',
    },
    attach_images: { type: 'boolean', description: '是否附图' },
    headless: { type: 'boolean', description: '强制无头' },
    loop: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: 'loop 参数',
    },
    preset: {
      type: 'json',
      jsonTypes: JSON_OBJECT_OR_STRING,
      description: 'preset 参数',
    },
  },
  outputSchema: OP_OUTPUT_SCHEMA,
  isConcurrencySafe: false,
  timeoutMs: T.plan,
  async run(args, { ctx, port, exec }) {
    return executeOp(ctx as HostContext, port, args, exec)
  },
}
