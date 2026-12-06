'use strict'

var env = require('./env.js')

var DEFAULT_BACKEND = env.DEFAULT_BACKEND
var LS_BACKEND_KEY = env.LS_BACKEND_KEY
var getConfiguredBackend = env.getConfiguredBackend
var stripTrailingSlashes = env.stripTrailingSlashes
var backend = env.backend
var msLabel = env.msLabel
var fetchJSON = env.fetchJSON

var OPS_POLL_BUSY_MS = 1000
var OPS_POLL_IDLE_MS = 2500
var OPS_MIN_POLL_MS = 800
var OPS_MAX_POLL_MS = 15000
var OPS_JOB_LIMIT = 6
var OPS_LOG_TAIL = 6000
var OPS_RAW_LIMIT = 4000
var LS_OPS_POLL_KEY = 'dsh-blender-plugin:panel:ops-poll-ms'
var LS_OPS_OPEN_KEY = 'dsh-blender-plugin:panel:ops-open'
var LS_SETTINGS_OPEN_KEY = 'dsh-blender-plugin:panel:settings-open'
var LS_RAW_KEY = 'dsh-blender-plugin:panel:raw'

// 台账真实回的词是 done / canceled（runtime/execution/jobs、ledger/recover），
// 队列自己的状态是 queued / assigned / running / completed；两套都认，免得面板里漏出英文原词。
var JOB_STATUS_LABELS = {
  running: '运行中',
  completed: '完成',
  done: '完成',
  failed: '失败',
  killed: '已取消',
  canceled: '已取消',
  queued: '排队',
  assigned: '已分配',
  pending: '待跑',
  unknown: '未知',
}
var BACKEND_SOURCE_LABELS = {
  localStorage: '本地面板覆盖',
  window: '宿主注入',
  config: '插件配置',
  default: '默认',
}

function readStoredFlag(key, fallback) {
  try {
    var v = window.localStorage.getItem(key)
    if (v === null) return fallback
    return v !== '0'
  } catch (e) {
    return fallback
  }
}

function storeFlag(key, on) {
  try {
    window.localStorage.setItem(key, on ? '1' : '0')
  } catch (e) {
    /* 隐私模式：只在本组件生命周期内记住 */
  }
}

function clampInt(v, lo, hi, fallback) {
  var n = Number(v)
  if (!isFinite(n)) return fallback
  return Math.max(lo, Math.min(hi, Math.round(n)))
}

function opsPollMs() {
  var raw
  try {
    raw = window.localStorage.getItem(LS_OPS_POLL_KEY)
  } catch (e) {
    raw = null
  }
  return clampInt(raw, OPS_MIN_POLL_MS, OPS_MAX_POLL_MS, OPS_POLL_IDLE_MS)
}

function storeOpsPollMs(ms) {
  var v = clampInt(ms, OPS_MIN_POLL_MS, OPS_MAX_POLL_MS, OPS_POLL_IDLE_MS)
  try {
    window.localStorage.setItem(LS_OPS_POLL_KEY, String(v))
  } catch (e) {
    /* ignore */
  }
  return v
}

/** 当前后端地址是谁给的：面板覆盖 > 宿主注入 > 插件配置 > 默认。 */
function backendSource() {
  try {
    if (window.localStorage.getItem(LS_BACKEND_KEY)) return 'localStorage'
  } catch (e) {
    /* ignore */
  }
  try {
    var injected = window.__DSH_BLENDER_BACKEND__
    if (typeof injected === 'string' && injected) return 'window'
  } catch (e) {
    /* ignore */
  }
  if (getConfiguredBackend() !== DEFAULT_BACKEND) return 'config'
  return 'default'
}

/** 规范化面板里的后端覆盖值（空 = 清除覆盖）；不碰存储，纯函数，便于测试。 */
function normalizeBackendOverride(value) {
  var s = String(value === null || value === undefined ? '' : value).trim()
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) return ''
  return stripTrailingSlashes(s)
}

/** 写/清后端覆盖（仅 localStorage）。返回是否落盘。 */
function setBackendOverride(value) {
  var v = normalizeBackendOverride(value)
  try {
    if (!v) window.localStorage.removeItem(LS_BACKEND_KEY)
    else window.localStorage.setItem(LS_BACKEND_KEY, v)
    return true
  } catch (e) {
    return false
  }
}

/** 复制文本：clipboard API 优先，退回隐藏 textarea（都失败就返回 false，不抛）。 */
function copyText(text) {
  var s = String(text === null || text === undefined ? '' : text)
  if (!s) return false
  try {
    if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(s)
      return true
    }
  } catch (e) {
    /* 没授权 / 非安全上下文 → 走 textarea */
  }
  try {
    var el = document.createElement('textarea')
    el.value = s
    document.body.appendChild(el)
    el.select()
    document.execCommand('copy')
    document.body.removeChild(el)
    return true
  } catch (e2) {
    return false
  }
}

/** 短 id：头 8 + 尾 4。台账 id 形如 `run-mwix9czp4lg5`，只留头部的话每一行都长得一样。 */
function shortId(id) {
  var s = String(id === null || id === undefined ? '' : id)
  return s.length <= 12 ? s : s.slice(0, 8) + '…' + s.slice(-4)
}

function jobStatusLabel(job) {
  var j = job && typeof job === 'object' ? job : {}
  var key = String(j.status || 'unknown')
  var label = JOB_STATUS_LABELS[key] || key
  return key === 'running' && j.stageName ? label + ' · ' + String(j.stageName) : label
}

function scopeLabel(scope) {
  if (!Array.isArray(scope)) return ''
  var out = []
  for (var i = 0; i < scope.length; i++) {
    var row = scope[i] && typeof scope[i] === 'object' ? scope[i] : {}
    var kind = String(row.kind || '')
    var value = String(row.value || '')
    if (!kind && !value) continue
    out.push(kind + (value ? ':' + value : ''))
  }
  return out.join(',')
}

/** 通道一行字：最近一次成功的年龄 + 在飞数 + AI 是否暂停。 */
function channelLabel(chan) {
  var c = chan && typeof chan === 'object' ? chan : {}
  var age = c.lastOkAgeMs === null || c.lastOkAgeMs === undefined ? null : Number(c.lastOkAgeMs)
  var base = age === null ? '通道无成功记录' : '通道最近 ok ' + msLabel(age) + '前'
  var inflight = Number(c.inflight) || 0
  if (inflight > 0) base += ' · 在飞 ' + inflight
  if (c.aiPaused === true) base += ' · AI 已暂停'
  return base
}

function leaseLabel(lease) {
  var l = lease && typeof lease === 'object' ? lease : {}
  if (l.active !== true) return '无写租约'
  var text =
    '写租约 ' + String(l.holder || 'anonymous') + ' · 剩余 ' + msLabel(Number(l.expiresInMs) || 0)
  if (l.holderAlive === false) text += ' · holder 已退出（下次写自动回收）'
  var scope = scopeLabel(l.scope)
  if (scope) text += ' · scope ' + scope
  return text
}

function renderLabel(render) {
  var r = render && typeof render === 'object' ? render : {}
  if (r.busy !== true) return '未在渲染'
  var text = '渲染中'
  if (r.ageMs !== null && r.ageMs !== undefined) text += ' · 已 ' + msLabel(Number(r.ageMs) || 0)
  if (r.scene) text += ' · ' + String(r.scene)
  return text
}

// ------------------------------------------------------------ 只读 HTTP
function opsUrlState() {
  return backend() + '/host/state'
}

function opsUrlHealth() {
  return backend() + '/health'
}

function opsUrlJobs(limit) {
  return backend() + '/host/jobs?limit=' + String(clampInt(limit, 1, 100, OPS_JOB_LIMIT))
}

function opsUrlJobLog(id, tail) {
  return (
    backend() +
    '/host/jobs/log?id=' +
    encodeURIComponent(String(id || '')) +
    '&tail=' +
    String(clampInt(tail, 1, 200000, OPS_LOG_TAIL))
  )
}

function opsUrlStatus() {
  return backend() + '/status'
}

function opsUrlDoctor() {
  return backend() + '/doctor'
}

/** 浏览器对「请求没回来」的统一说辞（Chromium / Firefox / Safari 各一句），不上面板。 */
var NET_FAIL_RE =
  /^(Failed to fetch|NetworkError when attempting to fetch resource\.?|Load failed)$/i

/**
 * 一份快照取不到时的可读文案 —— 不把浏览器的原话（`Failed to fetch`）直接甩给人。
 * status 0 = 请求本身没回来。`reachable`：同一轮里别的路由读到了 ⇒ Gateway 在、是这一条
 * 被浏览器拦下（老版本 Gateway 的 /health、/status、/doctor 没带跨源头）→ 重启就好；
 * 全读不到 ⇒ Gateway 没响应。少见的报错原文留在括号里，排错不丢线索。
 */
function fetchFailureText(res, reachable) {
  var raw = res && res.error ? String(res.error) : ''
  var detail = raw && !NET_FAIL_RE.test(raw) ? '（' + raw + '）' : ''
  if (res && res.status) return 'HTTP ' + res.status + detail
  return reachable
    ? '浏览器读不到这条响应 —— Gateway 版本过旧，这条路由没带跨源头，重启 Gateway 即可' + detail
    : 'Gateway 未响应（没启动，或后端地址 / 端口不对）' + detail
}

/** 一次取三份只读快照；单个失败只记进 errors，不拖垮其余两块。 */
async function fetchOpsSnapshot() {
  var out = { ts: Date.now(), state: null, health: null, jobs: null, errors: [] }
  var results = await Promise.all([
    fetchJSON(opsUrlState(), { cache: 'no-store' }),
    fetchJSON(opsUrlHealth(), { cache: 'no-store' }),
    fetchJSON(opsUrlJobs(OPS_JOB_LIMIT), { cache: 'no-store' }),
  ])
  var keys = ['state', 'health', 'jobs']
  // 同一轮里有谁读到过：读到的那些证明 Gateway 在，剩下的失败就不是「没启动」。
  var reachable = results.some(function (r) {
    return !!(r && r.ok)
  })
  var failed = []
  for (var i = 0; i < results.length; i++) {
    var res = results[i]
    var body = res && res.body ? res.body : null
    if (res && res.ok && body && body.ok !== false) out[keys[i]] = body
    else failed.push([keys[i], fetchFailureText(res, reachable)])
  }
  // 三条都没回来、而且原因相同（Gateway 没响应）：一句话就够，不按 state / health / jobs 各重复一遍。
  var same = failed.length === 3 && failed[0][1] === failed[1][1] && failed[0][1] === failed[2][1]
  if (same) out.errors.push(failed[0][1])
  else for (var f = 0; f < failed.length; f++) out.errors.push(failed[f][0] + '：' + failed[f][1])
  return out
}

/** 按需诊断：`/status`（版本 / addon / Blender）+ `/doctor`（verdict / 配置 / 修法）。 */
async function fetchDiagnostics() {
  var results = await Promise.all([
    fetchJSON(opsUrlStatus(), { cache: 'no-store' }),
    fetchJSON(opsUrlDoctor(), { cache: 'no-store' }),
  ])
  var out = { ts: Date.now(), status: null, doctor: null, error: '' }
  var gotStatus = !!(results[0] && results[0].ok && results[0].body)
  var gotDoctor = !!(results[1] && results[1].ok && results[1].body)
  if (gotStatus) out.status = results[0].body
  if (gotDoctor) out.doctor = results[1].body
  // 半份也要说出来：只读到 status 时 verdict 会是 unknown，不报就是让人对着「有缺口」猜。
  // （文案里不写裸的 '/doctor' / '/status'：客户端扫描门只认契约路由字面量。）
  if (!gotStatus && !gotDoctor) out.error = '诊断取不到：' + fetchFailureText(results[1], false)
  else if (!gotDoctor) out.error = 'doctor 没读到：' + fetchFailureText(results[1], true)
  else if (!gotStatus) out.error = 'status 没读到：' + fetchFailureText(results[0], true)
  return out
}

/** 作业日志尾部（stdout + stderr）。失败给 error 文本，不抛。 */
async function fetchJobLog(id) {
  var jobId = String(id || '')
  var res = await fetchJSON(opsUrlJobLog(jobId, OPS_LOG_TAIL), { cache: 'no-store' })
  if (!res || !res.body)
    return {
      id: jobId,
      text: '',
      error: '日志取不到：' + fetchFailureText(res, false),
    }
  if (res.body.ok === false)
    return {
      id: jobId,
      text: '',
      error: '作业不存在或已清理：' + String(res.body.error || 'unknown_job'),
    }
  var text =
    res.body.stdout === null || res.body.stdout === undefined ? '' : String(res.body.stdout)
  var err = res.body.stderr === null || res.body.stderr === undefined ? '' : String(res.body.stderr)
  if (err) text += (text ? '\n' : '') + '--- stderr ---\n' + err
  if (!text) text = '（这个作业还没有输出）'
  return { id: jobId, text: text, error: '' }
}

// ------------------------------------------------------------ 轮询（多个面板位共享）
var OPS_FEED = { payload: null, error: '', subscribers: [], timer: 0, started: false }

function notifyOps() {
  for (var i = 0; i < OPS_FEED.subscribers.length; i++) {
    try {
      OPS_FEED.subscribers[i](OPS_FEED)
    } catch (e) {
      /* 单个订阅者出错不影响别的面板位 */
    }
  }
}

/** 把新一轮快照并进旧 payload：诊断结果与已打开的日志跨轮询保留。 */
function mergeOps(prev, snap) {
  var base = prev && typeof prev === 'object' ? prev : {}
  return {
    ts: snap.ts,
    state: snap.state,
    health: snap.health,
    jobs: snap.jobs,
    errors: snap.errors,
    diagnostics: base.diagnostics || null,
    log: base.log || null,
  }
}

function opsBusyNow() {
  var p = OPS_FEED.payload
  if (!p) return false
  var st = p.state && typeof p.state === 'object' ? p.state : {}
  var running = st.jobs && typeof st.jobs === 'object' ? Number(st.jobs.running) || 0 : 0
  var render = st.render && typeof st.render === 'object' && st.render.busy === true
  return running > 0 || render
}

function scheduleOpsPoll() {
  var ms = opsBusyNow() ? OPS_POLL_BUSY_MS : opsPollMs()
  OPS_FEED.timer = window.setTimeout(function () {
    pollOps()
  }, ms)
}

function pollOps() {
  if (!OPS_FEED.started) return
  fetchOpsSnapshot().then(
    function (snap) {
      if (!OPS_FEED.started) return
      OPS_FEED.payload = mergeOps(OPS_FEED.payload, snap)
      OPS_FEED.error = ''
      notifyOps()
      scheduleOpsPoll()
    },
    function () {
      if (!OPS_FEED.started) return
      OPS_FEED.error = '运维面取不到：Gateway 未响应'
      notifyOps()
      scheduleOpsPoll()
    },
  )
}

function subscribeOps(listener) {
  OPS_FEED.subscribers.push(listener)
  if (!OPS_FEED.started) {
    OPS_FEED.started = true
    pollOps()
  }
  listener(OPS_FEED)
  return function () {
    OPS_FEED.subscribers = OPS_FEED.subscribers.filter(function (x) {
      return x !== listener
    })
    if (OPS_FEED.subscribers.length) return
    OPS_FEED.started = false
    if (OPS_FEED.timer) window.clearTimeout(OPS_FEED.timer)
    OPS_FEED.timer = 0
  }
}

async function refreshOpsFeed() {
  var snap = await fetchOpsSnapshot()
  OPS_FEED.payload = mergeOps(OPS_FEED.payload, snap)
  OPS_FEED.error = ''
  notifyOps()
  return OPS_FEED
}

async function refreshOpsDiagnostics() {
  var d = await fetchDiagnostics()
  var base = OPS_FEED.payload && typeof OPS_FEED.payload === 'object' ? OPS_FEED.payload : {}
  OPS_FEED.payload = {
    ts: base.ts || Date.now(),
    state: base.state || null,
    health: base.health || null,
    jobs: base.jobs || null,
    errors: base.errors || [],
    diagnostics: d,
    log: base.log || null,
  }
  notifyOps()
  return d
}

async function openOpsJobLog(id) {
  var log = await fetchJobLog(id)
  var base = OPS_FEED.payload && typeof OPS_FEED.payload === 'object' ? OPS_FEED.payload : {}
  OPS_FEED.payload = {
    ts: base.ts || Date.now(),
    state: base.state || null,
    health: base.health || null,
    jobs: base.jobs || null,
    errors: base.errors || [],
    diagnostics: base.diagnostics || null,
    log: log,
  }
  notifyOps()
  return log
}

function closeOpsJobLog() {
  if (!OPS_FEED.payload || typeof OPS_FEED.payload !== 'object') return
  OPS_FEED.payload = {
    ts: OPS_FEED.payload.ts,
    state: OPS_FEED.payload.state || null,
    health: OPS_FEED.payload.health || null,
    jobs: OPS_FEED.payload.jobs || null,
    errors: OPS_FEED.payload.errors || [],
    diagnostics: OPS_FEED.payload.diagnostics || null,
    log: null,
  }
  notifyOps()
}

module.exports = {
  OPS_POLL_BUSY_MS: OPS_POLL_BUSY_MS,
  OPS_POLL_IDLE_MS: OPS_POLL_IDLE_MS,
  OPS_JOB_LIMIT: OPS_JOB_LIMIT,
  OPS_RAW_LIMIT: OPS_RAW_LIMIT,
  LS_OPS_POLL_KEY: LS_OPS_POLL_KEY,
  LS_OPS_OPEN_KEY: LS_OPS_OPEN_KEY,
  LS_SETTINGS_OPEN_KEY: LS_SETTINGS_OPEN_KEY,
  LS_RAW_KEY: LS_RAW_KEY,
  BACKEND_SOURCE_LABELS: BACKEND_SOURCE_LABELS,
  OPS_FEED: OPS_FEED,
  readStoredFlag: readStoredFlag,
  storeFlag: storeFlag,
  opsPollMs: opsPollMs,
  storeOpsPollMs: storeOpsPollMs,
  backendSource: backendSource,
  normalizeBackendOverride: normalizeBackendOverride,
  setBackendOverride: setBackendOverride,
  copyText: copyText,
  shortId: shortId,
  jobStatusLabel: jobStatusLabel,
  scopeLabel: scopeLabel,
  channelLabel: channelLabel,
  leaseLabel: leaseLabel,
  renderLabel: renderLabel,
  opsUrlState: opsUrlState,
  opsUrlHealth: opsUrlHealth,
  opsUrlJobs: opsUrlJobs,
  opsUrlJobLog: opsUrlJobLog,
  opsUrlStatus: opsUrlStatus,
  opsUrlDoctor: opsUrlDoctor,
  fetchFailureText: fetchFailureText,
  fetchOpsSnapshot: fetchOpsSnapshot,
  fetchDiagnostics: fetchDiagnostics,
  fetchJobLog: fetchJobLog,
  subscribeOps: subscribeOps,
  refreshOpsFeed: refreshOpsFeed,
  refreshOpsDiagnostics: refreshOpsDiagnostics,
  openOpsJobLog: openOpsJobLog,
  closeOpsJobLog: closeOpsJobLog,
}
