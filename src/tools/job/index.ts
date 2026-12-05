/** blender_job：异步有界作业队列（render / headless），不含 worker 混杂逻辑。 */
import { T } from '../../constants.js'
import { JOB_OUTPUT_SCHEMA } from '../output-schema.js'
import {
  JSON_ARRAY_OR_STRING,
  JSON_ARRAY_STRING_INT,
  JSON_OBJECT_OR_STRING,
  type ToolParamDef,
  type ToolSpec,
} from '../spec.js'
import { executeJob } from './execute.js'

const ACTIONS = ['submit', 'status', 'wait', 'collect', 'cancel', 'list', 'perf', 'tune', 'help']

const JOB_PARAMETERS: Record<string, ToolParamDef> = {
  action: { type: 'string', description: ACTIONS.join('|') },
  kind: { type: 'string', description: 'render|headless' },
  id: { type: 'string', description: 'jobId' },
  file: { type: 'string', description: '.blend 路径' },
  output: { type: 'string', description: '输出模板' },
  outdir: { type: 'string', description: '输出目录' },
  frames: { type: 'json', jsonTypes: JSON_ARRAY_STRING_INT, description: '帧范围' },
  resolution: { type: 'json', jsonTypes: JSON_ARRAY_OR_STRING, description: '[w,h]' },
  samples: { type: 'integer', description: '采样数' },
  engine: { type: 'string', description: '渲染引擎' },
  script: { type: 'string', description: '脚本源码' },
  script_file: { type: 'string', description: '.py 路径' },
  timeout_ms: { type: 'integer', description: '超时 ms' },
  priority: { type: 'integer', description: '优先级' },
  tail: { type: 'integer', description: '日志字数' },
  render: {
    type: 'json',
    jsonTypes: JSON_OBJECT_OR_STRING,
    description: 'render 扩展参数',
  },
  headless: {
    type: 'json',
    jsonTypes: JSON_OBJECT_OR_STRING,
    description: 'headless 扩展参数',
  },
  list: {
    type: 'json',
    jsonTypes: JSON_OBJECT_OR_STRING,
    description: 'list 过滤参数',
  },
  tune: {
    type: 'json',
    jsonTypes: JSON_OBJECT_OR_STRING,
    description: 'tune 参数',
  },
}

export const JOB_SPEC: ToolSpec = {
  name: 'blender_job',
  effectKey: 'dsh-blender-plugin: job',
  description: '【异步作业】render/headless 长任务队列。文档见 blender_inspect(topic="job")。',
  parameters: JOB_PARAMETERS,
  outputSchema: JOB_OUTPUT_SCHEMA,
  isConcurrencySafe: false,
  timeoutMs: T.headless,
  async run(args, { ctx, port, exec }) {
    return executeJob(ctx, port, args, exec)
  },
}
