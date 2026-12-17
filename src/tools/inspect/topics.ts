/**
 * Offline progressive domain documentation for `blender_inspect(topic=...)`.
 *
 * Keeps tool descriptions concise while letting callers pull detailed contracts
 * on demand without touching Gateway or Blender.
 */
import { toolError, type ToolFailure } from '../errors.js'

export const INSPECT_TOPICS = [
  'index',
  'target',
  'session',
  'tx',
  'see',
  'job',
  'py',
  'op',
  'collab',
] as const

export type InspectTopic = (typeof INSPECT_TOPICS)[number]

const TOPIC_DOCS: Record<InspectTopic, string> = {
  index: [
    '# blender_inspect 离线域文档目录',
    '可用 topic：',
    '  - target  : 统一 target 寻址（gui / gui:<id> / worker / worker:<name>）',
    '  - session : GUI/Worker 会话生命周期、attach、grant/revoke、lock/unlock、reload（仅限 DSH）',
    '  - tx      : 独立事务写工具（checkpoint / rollback / list / prune / mark / revert）',
    '  - see     : 视点捕获（frame / sequence、aspect+max_size 固定档位、framing/sequence 参数块）',
    '  - job     : 异步队列（submit / status / wait / collect / cancel / list / perf / tune）',
    '  - py      : 在 ready GUI 或热无头 Worker 执行 Python（checkpoint / write_scope / digest）',
    '  - op      : 39 family / 283 catalog 算子（plan / loop / opt / preset）',
    '  - collab  : 多 Agent 写作用域（write_scope）、人类操作保护与安全观察模式',
  ].join('\n'),
  target: [
    '# target 寻址规范',
    '适用于 blender_session / blender_tx / blender_py / blender_see：',
    '  - "gui"（默认）       : 当前会话绑定的 GUI Blender 实例',
    '  - "gui:<instance_id>": 指定多实例中的某个 GUI 实例',
    '  - "worker"           : 默认热无头 Worker（headless_default）',
    '  - "worker:<name>"    : 命名热无头 Worker（长驻内核，保留内存场景状态）',
    '无 ready GUI 时不会自动拉起进程；热无头需先 blender_session(action="start", target="worker")。',
  ].join('\n'),
  session: [
    '# blender_session 契约',
    '常用 action：list | status | doctor | attach | claim | detach | release | reload（仅限 DSH）',
    '归属接管：claim(force=true) 由同机主 agent 直接接管（上一轮会话已结束但锁还在时不用先 release）',
    '授权与锁：grant | revoke | grants | lock | unlock | locks | presence | heartbeat',
    'mark_read / presence / heartbeat / detach 可省 session_id（按 target 解析你的会话）',
    '生命周期：start | stop（target=worker 还支持 restart | reset | relocate）',
    '结构化子块：grant={target_agent_id,target_dsh_session_id,target_host_id,grant_id,request_id,ttl_ms}',
    'worker={kind,wait_ms,file,engine,preload,gpu}；options={note,dry_run,reason,probeFixture,forceNoAddon}。',
  ].join('\n'),
  tx: [
    '# blender_tx 事务契约（isConcurrencySafe: false）',
    '统一管理 GUI 与 Worker 的快照和标记回滚（需 exclusive 写权限）：',
    '  - op="checkpoint"（别名 snapshot）: 保存场景快照（可带 label/note/outdir）',
    '  - op="rollback"（别名 restore）   : 恢复快照（label 可传 "last"）',
    '  - op="list"（别名 checkpoints）   : 列出已有快照',
    '  - GUI 额外支持：prune(keep) / mark(label,objects) / revert(label) / marks / drop',
  ].join('\n'),
  see: [
    '# blender_see 视点捕获契约',
    'mode="frame"（默认单帧）| "sequence"（固定机位序列帧）。',
    'GUI 固定档位（aspect + max_size 必须配对，不夹取）：',
    '  - 1:1 : 544 / 768 / 1024 / 1280',
    '  - 4:3 : 640 / 960 / 1280',
    '  - 16:9: 1024（默认）/ 1152 / 1280',
    'framing={viewpoint,from,look_at,lens,ortho,ortho_scale,fit,fit_object,fit_margin,roi,direction,clip_start,full,area,shading,overlays,diagnostics,preset}',
    'roi={bbox:[[x0,y0,z0],[x1,y1,z1]]} | {center:[x,y,z],radius[,direction]}：custom 专用特写取景，与 from/look_at/fit/ortho_scale 互斥；细节估计 < 8px 时回 resolution_warning 并给可直接复用的 roi。',
    'preset="inspection"：只读高对比检视预设（Cavity + 轮廓线 + 中性灰模 + 线框叠加；frame 可用，sequence/full 不接受），出图后逐项还原并回读校验；失败进 degraded + preset_warning（不静默）。不能与 shading/overlays 同时给。',
    'resolution_warning：显式 roi 按 roi 最窄档；没给 roi 时按 px_per_mm + 可见目标（fit bbox 优先，其次 scene_bbox.span）估算，< 8px 同样给 estimated_px / detail_mm / source / suggest.roi；没有 px_per_mm 或目标尺寸时不写。',
    'sequence={seconds,fps,frames}。PANO/DOF 最终渲染请走 blender_job(kind="render")。',
  ].join('\n'),
  job: [
    '# blender_job 异步队列契约',
    '唯一长任务队列（pending 64 / GPU 1 / CPU 2）：',
    '  - action="submit", kind="render"  : 声明式最终渲染（file/output/frames/resolution/samples/engine/render）',
    '  - action="submit", kind="headless": 离线 blender -b 跑脚本（script/script_file/file/headless）',
    '  - action="wait" / "status" / "collect" / "cancel" / "list" / "perf" / "tune"',
    'submit 立即返回 job_id；client 超时不等于作业失败，按 job_id 轮询 wait/collect。',
  ].join('\n'),
  py: [
    '# blender_py 执行契约',
    '在 ready GUI 或热无头 Worker 中执行 Python（无会话直接拒绝）：',
    '  - GUI 默认 see=true（跑完抓视口一帧）且 checkpoint="auto"（先留 blender_tx 回退点）',
    '  - write_scope 默认 exclusive，可收窄为 collection:X / prefix:P / object:id',
    '  - Worker 支持 digest=true（计算前后场景哈希）与 purge="mod1,mod2"（热清理）',
    '超过 ~1s 的重活/批量渲染请用 blender_job(kind="headless")。',
  ].join('\n'),
  op: [
    '# blender_op 算子契约',
    'action="plan"（默认）: 39 family / 283 op 主入口，op="catalog" 看目录，op="catalog" + args={format:"json"} 取结构化目录。',
    '无会话 + args.file 时白名单只读/检查 op 自动走本地无头车道；headless=true 强制走无头。',
    'action="loop"（loop={target,session,spec,history,board,limit,groups,top,include_variants,note,iterations}）',
    'action="opt"（op="analyze"|"join"）；action="preset"（preset={name,kind,tags,names,targets,data,overwrite,note}）。',
  ].join('\n'),
  collab: [
    '# 多 Agent 协作与人类操作保护',
    '  - write_scope: exclusive | collection:<名> | prefix:<前缀> | object:<uid> | aspect:<白名单> | frames:START-END',
    '  - 人类锁/EditMode 守卫：写前主线程检查人类编辑与 EditMode，冲突即拦截并提示',
    '  - AI 安全观察模式：支持专属 ViewLayer 隔离与一键观战/接管状态切换',
    '  - 交付门禁：gate_preflight / gate_checkpoint / gate_deliver（verdict 为 pass / fail / degraded）',
  ].join('\n'),
}

export type TopicLookupResult =
  | { ok: true; topic: InspectTopic; text: string; topics: readonly string[] }
  | { ok: false; failure: ToolFailure }

export function lookupInspectTopic(rawTopic: string): TopicLookupResult {
  const key = rawTopic.trim().toLowerCase() as InspectTopic
  if (key in TOPIC_DOCS) {
    return { ok: true, topic: key, text: TOPIC_DOCS[key], topics: INSPECT_TOPICS }
  }
  return {
    ok: false,
    failure: toolError(
      'invalid_params',
      '未知 inspect topic：' + rawTopic,
      '可用 topic：' + INSPECT_TOPICS.join(' | '),
    ),
  }
}
