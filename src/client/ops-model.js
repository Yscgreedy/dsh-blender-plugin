'use strict'

var env = require('./env.js')
var opsFeed = require('./ops-feed.js')

var backend = env.backend
var shortPath = env.shortPath
var msLabel = env.msLabel
var OPS_RAW_LIMIT = opsFeed.OPS_RAW_LIMIT
var BACKEND_SOURCE_LABELS = opsFeed.BACKEND_SOURCE_LABELS
var opsPollMs = opsFeed.opsPollMs
var backendSource = opsFeed.backendSource
var shortId = opsFeed.shortId
var jobStatusLabel = opsFeed.jobStatusLabel
var channelLabel = opsFeed.channelLabel
var leaseLabel = opsFeed.leaseLabel
var renderLabel = opsFeed.renderLabel

/** 作业状态 → 胶囊色调：跑着蓝、完成绿、失败红、取消黄，其余中性。 */
function jobTone(status) {
  if (status === 'running') return 'info'
  if (status === 'done' || status === 'completed') return 'ok'
  if (status === 'failed') return 'err'
  if (status === 'killed' || status === 'canceled') return 'warn'
  return 'idle'
}

/** 连接三态：三份快照都在 = 已连接；只到一部分 = 部分取不到；一份都没有 = 未连接。 */
function connectionTone(ops) {
  var o = ops && typeof ops === 'object' ? ops : {}
  var got = [o.state, o.health, o.jobs].filter(function (x) {
    return !!x
  }).length
  return !o.ts && !got ? 'idle' : got === 3 ? 'ok' : got ? 'warn' : 'err'
}
var CONNECTION_TONE_LABELS = {
  idle: '连接中…',
  ok: '已连接',
  warn: '部分取不到',
  err: '未连接',
}

/**
 * 连接区标题下的一排状态胶囊，每条是 [色调, 文字, key]；读到了快照才给。
 * `lastOkAgeMs` 是「上一次成功命令多久以前」—— 空闲时会一直涨，不是心跳，不拿它判通道好坏。
 */
/** 仅在没有更晚的成功命令时才把 lastError 当成「当前出错」，避免连上后红灯一直挂着。 */
function hasActiveChannelError(chan) {
  if (!chan || !chan.lastError) return false
  var okAge = chan.lastOkAgeMs
  var errAge = chan.lastErrorAgeMs
  if (okAge !== null && okAge !== undefined && errAge !== null && errAge !== undefined) {
    if (Number(okAge) < Number(errAge)) return false
  }
  return true
}

function connectionStates(chan, lease, render, tone) {
  var chanOk = chan.lastOkAgeMs !== null && chan.lastOkAgeMs !== undefined
  var chanErr = hasActiveChannelError(chan)
  return [
    [
      chanErr ? 'err' : chanOk ? 'ok' : 'idle',
      chanErr ? '通道出错' : channelLabel({ lastOkAgeMs: chan.lastOkAgeMs }),
      'channel',
    ],
    [chan.aiPaused === true && 'warn', 'AI 已暂停', 'ai-paused'],
    [Number(chan.inflight) > 0 && 'info', '在飞 ' + Number(chan.inflight), 'inflight'],
    [render.busy === true && 'info', '渲染中', 'render'],
    [!!lease && lease.active === true && 'info', '写租约', 'lease'],
  ]
    .filter(function (s) {
      return !!s[0] && tone !== 'idle' && tone !== 'err'
    })
    .map(function (s) {
      return { tone: s[0], text: s[1], key: 'state-' + s[2] }
    })
}

/** Gateway 进程一行：pid · 运行时长 · 内存（缺哪个跳哪个）。 */
function gatewayLine(c) {
  var conn = c && typeof c === 'object' ? c : {}
  var parts = []
  if (conn.gatewayPid) parts.push('pid ' + conn.gatewayPid)
  if (conn.uptimeLabel) parts.push('运行 ' + conn.uptimeLabel)
  if (conn.rssLabel) parts.push('RSS ' + conn.rssLabel)
  return parts.join(' · ')
}

/**
 * 运维面的全部显示字段。入参是三份快照（可为 null），出参只含字符串/数字/数组，
 * 缺失一律降级成 `''` / `null`，绝不让面板因为一个缺字段整块消失。
 */
function panelOpsModel(ops, now) {
  var o = ops && typeof ops === 'object' ? ops : {}
  var st = o.state && typeof o.state === 'object' ? o.state : {}
  var hl = o.health && typeof o.health === 'object' ? o.health : {}
  var jb = o.jobs && typeof o.jobs === 'object' ? o.jobs : {}
  var diag = o.diagnostics && typeof o.diagnostics === 'object' ? o.diagnostics : null
  var chan = st.channel && typeof st.channel === 'object' ? st.channel : {}
  // /host/state 只给 pid+uptime，/health 还多一个 rssMB：逐字段合并，别整块二选一。
  var bkState = st.backend && typeof st.backend === 'object' ? st.backend : {}
  var bkHealth = hl.backend && typeof hl.backend === 'object' ? hl.backend : {}
  var bk = {
    pid: bkState.pid || bkHealth.pid || null,
    uptimeMs: bkState.uptimeMs || bkHealth.uptimeMs || 0,
    rssMB: bkState.rssMB || bkHealth.rssMB || 0,
  }
  var prov = hl.provenance && typeof hl.provenance === 'object' ? hl.provenance : {}
  var gw = hl.gateway && typeof hl.gateway === 'object' ? hl.gateway : {}
  var lease =
    st.lease && typeof st.lease === 'object'
      ? st.lease
      : hl.lease && typeof hl.lease === 'object'
        ? hl.lease
        : {}
  var render = st.render && typeof st.render === 'object' ? st.render : {}
  var errors = Array.isArray(o.errors) ? o.errors : []
  var problems = []
  for (var e = 0; e < errors.length && problems.length < 3; e++) problems.push(String(errors[e]))
  if (hasActiveChannelError(chan))
    problems.push('通道最后错误：' + String(chan.lastError).slice(0, 160))
  if (chan.diagnosis) problems.push('诊断：' + String(chan.diagnosis))

  var rawJobs = Array.isArray(jb.jobs) ? jb.jobs : []
  var jobRows = []
  for (var i = 0; i < rawJobs.length; i++) {
    var job = rawJobs[i] && typeof rawJobs[i] === 'object' ? rawJobs[i] : {}
    jobRows.push({
      id: String(job.id || ''),
      short: shortId(job.id),
      kind: String(job.kind || 'job'),
      status: String(job.status || 'unknown'),
      statusLabel: jobStatusLabel(job),
      msLabel: msLabel(Number(job.ms) || 0),
      pid: job.pid === null || job.pid === undefined ? null : Number(job.pid),
    })
  }

  var source = backendSource()
  var tone = connectionTone(o)
  var dg = null
  if (diag) {
    var doc = diag.doctor && typeof diag.doctor === 'object' ? diag.doctor : {}
    var stt = diag.status && typeof diag.status === 'object' ? diag.status : {}
    var cfg = doc.config && typeof doc.config === 'object' ? doc.config : {}
    var readiness =
      doc.readiness && typeof doc.readiness === 'object'
        ? doc.readiness
        : stt.readiness && typeof stt.readiness === 'object'
          ? stt.readiness
          : {}
    var addon = readiness.addon && typeof readiness.addon === 'object' ? readiness.addon : {}
    var blender = stt.blender && typeof stt.blender === 'object' ? stt.blender : {}
    var next = Array.isArray(doc.next_actions)
      ? doc.next_actions
      : Array.isArray(stt.next_actions)
        ? stt.next_actions
        : []
    var diagnosis = doc.diagnosis && typeof doc.diagnosis === 'object' ? doc.diagnosis : null
    var workDir = cfg.workDir && typeof cfg.workDir === 'object' ? cfg.workDir : {}
    var blenderVersion = blender.version ? String(blender.version) : ''
    var blenderExe = blender.exe ? String(blender.exe) : ''
    var blenderLine = [blenderVersion, blenderExe && shortPath(blenderExe)]
      .filter(Boolean)
      .join(' · ')
    var pairs = [
      ['HTTP', String(cfg.http || '')],
      ['Gateway', String(cfg.gateway || '')],
      ['工作目录', String(workDir.win || workDir.wsl || '')],
      ['Blender', blenderLine ? '' : cfg.blenderExe ? shortPath(String(cfg.blenderExe)) : ''],
      ['配置文件', cfg.configFile ? shortPath(String(cfg.configFile)) : '（默认）'],
      ['租约 TTL', cfg.leaseTtlMs ? msLabel(Number(cfg.leaseTtlMs)) : ''],
      ['平台', String(cfg.platform || '') + (cfg.distro ? '/' + String(cfg.distro) : '')],
    ]
    var configRows = []
    for (var c = 0; c < pairs.length; c++) {
      if (pairs[c][1]) configRows.push({ label: pairs[c][0], value: pairs[c][1] })
    }
    var pluginVersion = String(stt.pluginVersion || (stt.plugin && stt.plugin.version) || '')
    var provenance = String(
      (stt.plugin && stt.plugin.provenance && stt.plugin.provenance.verdict) || prov.verdict || '',
    )
    var ready =
      addon.ready_instances === null || addon.ready_instances === undefined
        ? null
        : Number(addon.ready_instances)
    var instanceId = addon.instanceId ? String(addon.instanceId) : ''
    var ageLabel = diag.ts
      ? msLabel(Math.max(0, (Number(now) || Date.now()) - Number(diag.ts))) + '前'
      : ''
    dg = {
      verdict: String(doc.verdict || 'unknown'),
      ok: doc.ok === true,
      error: String(diag.error || ''),
      summary: String((diagnosis && diagnosis.summary) || stt.addonError || '').slice(0, 300),
      fix: String((diagnosis && diagnosis.fix) || '').slice(0, 240),
      readyInstances: ready,
      instanceId: instanceId,
      pluginVersion: pluginVersion,
      provenance: provenance,
      blenderVersion: blenderVersion,
      blenderExe: blenderExe,
      nextActions: next.slice(0, 3).map(function (x) {
        return String(x)
      }),
      configRows: configRows,
      ageLabel: ageLabel,
      // 渲染树直接显示的两行：文案在这里拼好，渲染函数不拼。
      headLine: [
        pluginVersion,
        provenance && 'provenance ' + provenance,
        '就绪 ' + (ready === null ? '-' : String(ready)),
        instanceId && 'addon ' + instanceId,
        ageLabel,
      ]
        .filter(Boolean)
        .join(' · '),
      blenderLine: blenderLine,
    }
  }

  var rawText
  try {
    rawText = JSON.stringify(
      {
        ts: o.ts || null,
        state: o.state || null,
        health: o.health || null,
        jobs: o.jobs || null,
      },
      null,
      1,
    ).slice(0, OPS_RAW_LIMIT)
  } catch (e) {
    rawText = '（原始快照无法序列化）'
  }

  var log = null
  if (o.log && typeof o.log === 'object') {
    log = {
      id: String(o.log.id || ''),
      short: shortId(o.log.id),
      text: String(o.log.text || ''),
      error: String(o.log.error || ''),
    }
  }

  return {
    ready: !!(o.state || o.health),
    ts: Number(o.ts) || 0,
    errors: errors,
    problems: problems,
    problemLabel: problems.length ? problems[0] : '',
    connection: {
      tone: tone,
      toneLabel: CONNECTION_TONE_LABELS[tone] || tone,
      states: connectionStates(chan, lease, render, tone),
      backendLabel: backend(),
      backendSource: source,
      backendSourceLabel: BACKEND_SOURCE_LABELS[source] || source,
      gatewayPid: Number(gw.pid) || Number(bk.pid) || null,
      uptimeLabel: bk.uptimeMs ? msLabel(Number(bk.uptimeMs)) : '',
      rssLabel: bk.rssMB ? String(Math.round(Number(bk.rssMB))) + ' MB' : '',
      pluginVersion: String(prov.pluginVersion || ''),
      provenance: String(prov.verdict || ''),
      channelLabel: channelLabel(chan),
      inflight: Number(chan.inflight) || 0,
      lastCmd: String(chan.lastCmd || ''),
      aiPaused: chan.aiPaused === true,
      channelError: hasActiveChannelError(chan) ? String(chan.lastError) : '',
      leaseLabel: leaseLabel(lease),
      leaseActive: lease && lease.active === true,
      renderLabel: renderLabel(render),
      renderBusy: !!(render && render.busy === true),
    },
    jobs: {
      running: Number(jb.running) || 0,
      total: Number(jb.total) || jobRows.length,
      rows: jobRows,
      shown: jobRows.length,
      log: log,
      label:
        '运行中 ' + (Number(jb.running) || 0) + ' ｜ 共 ' + (Number(jb.total) || jobRows.length),
    },
    diagnostics: dg,
    settings: {
      backend: backend(),
      backendSource: source,
      backendSourceLabel: BACKEND_SOURCE_LABELS[source] || source,
      pollMs: opsPollMs(),
    },
    rawText: rawText,
    opsLabel: channelLabel(chan),
  }
}

module.exports = {
  jobTone: jobTone,
  connectionTone: connectionTone,
  CONNECTION_TONE_LABELS: CONNECTION_TONE_LABELS,
  connectionStates: connectionStates,
  gatewayLine: gatewayLine,
  panelOpsModel: panelOpsModel,
}
