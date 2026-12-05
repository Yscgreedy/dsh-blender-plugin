/** blender_see：GUI / Worker 视点捕获（viewpoint=viewport|camera|custom，mode=frame|sequence）。 */
import { T } from '../../constants.js'
import type { HostContext } from '../../host/context.js'
import { resolveSession } from '../shared/session.js'
import { parseTarget } from '../shared/target.js'
import {
  JSON_ARRAY_OR_STRING,
  JSON_ARRAY_STRING_INT,
  JSON_BOOL_STRING_ARRAY,
  type ToolParamDef,
  type ToolSpec,
} from '../spec.js'
import { executeSee, executeWorkerSee } from './execute.js'

function seeParameters(): Record<string, ToolParamDef> {
  return {
    target: {
      type: 'string',
      description: '目标：gui（默认）| gui:<instance_id> | worker | worker:<name>',
    },
    mode: { type: 'string', description: 'frame（默认，单帧）| sequence（固定机位序列帧）' },
    camera: {
      type: 'string',
      description:
        'viewpoint=camera 时可选相机名；省略或 true = scene.camera。其他 viewpoint 不接受',
    },
    aspect: {
      type: 'string',
      description:
        '1:1（544/768/1024/1280）| 4:3（640/960/1280）| 16:9（1024/1152/1280，默认）。viewport/custom/sequence 用；camera 也接受（按该比例重算分辨率，不改相机）',
    },
    max_size: {
      type: 'integer',
      description:
        '固定档位，必须与 aspect 配对：1:1 544/768/1024/1280；4:3 640/960/1280；16:9 1024/1152/1280；camera 544/768/1024/1280。默认 1024。' +
        '跨档位直接 invalid_params（例：aspect=16:9 + max_size=768 被拒，768 只属于 1:1/camera），不夹取',
    },
    from: {
      type: 'json',
      jsonTypes: JSON_ARRAY_OR_STRING,
      description:
        '【custom】相机位置（世界坐标）："7,-7,5" / "7, -7, 5" / [7,-7,5] 都收，共 3 个数字；坏值回 invalid_params 并回显原值',
    },
    look_at: {
      type: 'json',
      jsonTypes: JSON_ARRAY_OR_STRING,
      description:
        '【custom】看向的点（世界坐标）："0,0,1" / "0, 0, 1" / [0,0,1] 都收，共 3 个数字',
    },
    lens: { type: 'number', description: '【custom】焦距 mm，默认 50' },
    ortho: { type: 'boolean', description: '【custom】正交投影（配合 ortho_scale）' },
    ortho_scale: { type: 'number', description: '【custom】正交尺度（贴长边），默认 10' },
    fit: {
      type: 'string',
      description:
        '【custom】自动取景 object|scene|对象名：按 bbox 一次框全（省略 from/look_at），回执带 px_per_mm',
    },
    fit_object: {
      type: 'json',
      jsonTypes: JSON_BOOL_STRING_ARRAY,
      description: '【custom】fit 别名（true/对象名/数组）',
    },
    fit_margin: { type: 'number', description: '【custom/worker】自动取景留白比例（默认 1.2）' },
    clip_start: {
      type: 'number',
      description: '【custom/current/camera】近裁剪面 BU；近摄全白时调小（默认 0.1）',
    },
    full: {
      type: 'boolean',
      description: 'frame+viewport：整窗口截图（省略 area = 整窗口；固定 1024 长边）',
    },
    area: { type: 'integer', description: 'full=true 时只截某个区域（省略 = 整个窗口）' },
    shading: {
      type: 'string',
      description: '【custom/sequence】临时着色 WIREFRAME/SOLID/MATERIAL/RENDERED，出图后还原',
    },
    overlays: { type: 'boolean', description: '【custom/sequence】临时开关覆盖物，出图后还原' },
    diagnostics: {
      type: 'boolean',
      description: '【frame+custom】强制跑覆盖率/空帧诊断（默认按需）',
    },
    seconds: { type: 'number', description: '【sequence】采样时长，0.2–20 秒，默认 2' },
    fps: {
      type: 'number',
      description: '【sequence】采样频率，0.5–8，默认 4；帧数 round(seconds*fps) ≤32',
    },
    frames: {
      type: 'json',
      jsonTypes: JSON_ARRAY_STRING_INT,
      description: '【worker sequence】指定帧列表/区间',
    },
    force: { type: 'boolean', description: '同画面默认不重复附图；true 强制重发' },
  }
}

export const SEE_SPEC: ToolSpec = {
  name: 'blender_see',
  effectKey: 'dsh-blender-plugin: see',
  description:
    '【看画面】统一服务 GUI 与 Worker（target=gui|gui:<id>|worker[:<name>]）：viewpoint=viewport/camera/custom，mode=frame（默认单帧）或 sequence（固定机位序列帧）。' +
    'GUI 固定档位 aspect=1:1（544/768/1024/1280）、4:3（640/960/1280）、16:9（1024/1152/1280），默认 16:9+1024；camera 只取当前帧求值，PANO/DOF 走 blender_job(kind=render)。',
  parameters: seeParameters(),
  isConcurrencySafe: true,
  timeoutMs: T.see,
  async run(args, { ctx, port, exec }) {
    const targetRes = parseTarget(args.target, ['gui', 'worker'])
    if (!targetRes.ok) return targetRes.failure
    if (targetRes.target.kind === 'worker') {
      return executeWorkerSee(ctx, port, args, targetRes.target.session, exec)
    }
    const instanceId = targetRes.target.kind === 'gui' ? targetRes.target.instanceId : undefined
    const ref = await resolveSession(port, undefined, instanceId)
    // 保留结构化的 session_required（含 instance 线索），不再重建一个丢失上下文的失败。
    if (!ref.ok) return ref.failure
    return executeSee(ctx as HostContext, port, args, ref.row)
  },
}
