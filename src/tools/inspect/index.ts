/** blender_inspect：只读命令目录、执行与离线域文档（topic）。 */
import { T } from '../../constants.js'
import { INSPECT_OUTPUT_SCHEMA } from '../output-schema.js'
import { JSON_OBJECT_OR_STRING, type ToolSpec } from '../spec.js'
import { executeInspect } from './execute.js'

export const INSPECT_SPEC: ToolSpec = {
  name: 'blender_inspect',
  effectKey: 'dsh-blender-plugin: inspect',
  description:
    '【只读检查】command=<名> 执行 addon 只读命令（省略=help），或 topic=<域> 离线查文档（index|target|session|tx|see|job|py|op|collab）。',
  parameters: {
    command: { type: 'string', description: '只读命令名（省略=help）' },
    args: { type: 'json', jsonTypes: JSON_OBJECT_OR_STRING, description: '命令参数 JSON' },
    topic: {
      type: 'string',
      description: '离线域文档：index|target|session|tx|see|job|py|op|collab',
    },
    force_headless: {
      type: 'boolean',
      description: 'bpy_api_lookup 走无头探针（source=headless）',
    },
    expect_version: { type: 'string', description: 'bpy_api_lookup 期望 Blender 版本' },
    version_fixture: { type: 'string', description: '测试注入版本覆盖' },
  },
  outputSchema: INSPECT_OUTPUT_SCHEMA,
  isConcurrencySafe: true,
  timeoutMs: T.commands,
  async run(args, { port }) {
    return executeInspect(port, args)
  },
}
