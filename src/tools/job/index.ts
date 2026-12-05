/** blender_job：异步有界作业队列（render / headless），不含 worker 混杂逻辑。 */
import { T } from '../../constants.js'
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
  action: {
    type: 'string',
    description: ACTIONS.join(' | ') + '（默认：带 kind 则 submit，否则 list）',
  },
  kind: { type: 'string', description: 'submit：render（声明式渲染）| headless（跑脚本）' },
  id: { type: 'string', description: 'status/wait/collect/cancel 的 jobId' },
  file: { type: 'string', description: 'render/headless：.blend 路径' },
  output: { type: 'string', description: 'render：输出文件模板（如 //render/frame_####）' },
  outdir: { type: 'string', description: 'render/headless：输出目录' },
  frames: {
    type: 'json',
    jsonTypes: JSON_ARRAY_STRING_INT,
    description: 'render：帧区间 [start,end]、"1-10" 或单帧 5',
  },
  resolution: {
    type: 'json',
    jsonTypes: JSON_ARRAY_OR_STRING,
    description: 'render：[width,height]',
  },
  samples: { type: 'integer', description: 'render：采样数' },
  engine: {
    type: 'string',
    description: 'render/headless：CYCLES / BLENDER_EEVEE_NEXT / BLENDER_WORKBENCH',
  },
  script: { type: 'string', description: 'headless：Python 脚本源码' },
  script_file: { type: 'string', description: 'headless：磁盘上的 .py 脚本路径' },
  timeout_ms: {
    type: 'integer',
    description: 'wait：等待上限毫秒（默认 120000，最大 600000）；headless：进程超时',
  },
  priority: { type: 'integer', description: 'submit：队列优先级（-100..100，默认 0）' },
  tail: { type: 'integer', description: 'collect：日志尾部字符数（默认 4000）' },
  render: {
    type: 'json',
    jsonTypes: JSON_OBJECT_OR_STRING,
    description: 'render 扩展参数：{format,camera,device,compute_device_type,channels,pre_script}',
  },
  headless: {
    type: 'json',
    jsonTypes: JSON_OBJECT_OR_STRING,
    description:
      'headless 扩展参数：{preload,factory_startup,bootstrap,workdir,include_noise,out_json,args,env,device,compute_device_type}',
  },
  list: {
    type: 'json',
    jsonTypes: JSON_OBJECT_OR_STRING,
    description: 'list 过滤参数：{state,owner,limit,offset,since_ms}',
  },
  tune: {
    type: 'json',
    jsonTypes: JSON_OBJECT_OR_STRING,
    description: 'tune 参数：{op:"status|analyze|apply|revert|help",args:{...}}',
  },
}

export const JOB_SPEC: ToolSpec = {
  name: 'blender_job',
  effectKey: 'dsh-blender-plugin: job',
  description:
    '【异步作业 / 渲染队列】唯一长任务队列入口：submit 立即返回 jobId；status/wait/collect/cancel/list/perf/tune 观察与控制。' +
    'kind=render 为声明式最终渲染；kind=headless 为离线 blender -b 跑脚本。' +
    '队列有界 pending 64 / GPU 1 / CPU 2；常驻热无头内核已迁至 target="worker[:<name>]"（配合 blender_session/py/see/tx）。',
  parameters: JOB_PARAMETERS,
  isConcurrencySafe: false,
  timeoutMs: T.headless,
  async run(args, { ctx, port, exec }) {
    return executeJob(ctx, port, args, exec)
  },
}
