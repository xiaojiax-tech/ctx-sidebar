// ctx-sidebar: a native Claude Code mods-API plugin.
// Shows a right-hand Context pane (or a framed region above the prompt when the
// terminal is narrow) with:
//   - context window fill against the auto-compact window (272k) and threshold
//   - cache hit rate: last response and whole-session cumulative, requests,
//     misses, cache writes (provider-managed TTL is not shown: it varies by
//     provider and Claude Code's status JSON only carries a generic guess)
//   - /context-style breakdown, cost estimate, rate limits, git branch
//
// Everything is local: $.session.usage({ breakdown: 'summary' }) runs no model
// request, and the statusLine bridge (status-bridge.mjs) only copies Claude
// Code's stdin JSON to a per-session file.

const PANE = 'ctx-sidebar'
const PANE_TITLE = '上下文'
const FALLBACK_BUFFER = 33000

let timer = null
let ticks = 0
let native = null
let nativeError = null
let bridge = null
let bridgeError = null
let bridgePath = null
let sessionId = ''
let modelName = ''
let placed = null
let settingWindow = null

function cleanError(err) {
  if (!err) return 'unknown'
  const msg = err && err.message ? err.message : err
  return String(msg).slice(0, 200)
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v)
}

function num0(v) {
  return isNum(v) ? v : 0
}

function firstNumber() {
  for (let i = 0; i < arguments.length; i++) {
    if (isNum(arguments[i])) return arguments[i]
  }
  return undefined
}

function fmtTokens(n) {
  if (!isNum(n)) return '--'
  const a = Math.abs(n)
  if (a >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M'
  if (a >= 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k'
  if (a >= 1000) return (n / 1e3).toFixed(2).replace(/\.?0+$/, '') + 'k'
  return String(Math.round(n))
}

function fmtPct(p) {
  if (!isNum(p)) return '--'
  if (p >= 100) return p.toFixed(0) + '%'
  return (p >= 10 ? p.toFixed(0) : p.toFixed(1)) + '%'
}

// Terminal column width of one Unicode code point (East Asian wide = 2).
function codePointWidth(cp) {
  if (cp >= 0x1100 && (
    cp <= 0x115f ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )) return 2
  return 1
}

function dispWidth(str) {
  let w = 0
  for (const ch of String(str == null ? '' : str)) w += codePointWidth(ch.codePointAt(0))
  return w
}

function truncate(str, width) {
  const w = Math.max(0, Math.floor(width))
  const s = String(str == null ? '' : str)
  if (dispWidth(s) <= w) return s
  if (w <= 0) return ''
  if (w === 1) return '…'
  let out = ''
  let used = 0
  const target = w - 1
  for (const ch of s) {
    const cw = codePointWidth(ch.codePointAt(0))
    if (used + cw > target) break
    out += ch
    used += cw
  }
  return out + '…'
}

function progressBar(frac, width) {
  const w = Math.max(4, Math.floor(width))
  const f = isNum(frac) ? Math.max(0, Math.min(1, frac)) : 0
  const filled = Math.round(f * w)
  return '█'.repeat(filled) + '░'.repeat(w - filled)
}

const MISS_CAUSE_LABEL = {
  tools_changed: '工具定义变化',
  tool_changed: '工具定义变化',
  system_changed: '系统提示变化',
  system_prompt_changed: '系统提示变化',
  model_changed: '模型变化',
  ttl_expired: '缓存过期',
  expired: '缓存过期',
  prefix_changed: '前缀变化',
  input_changed: '输入前缀变化',
  conversation_changed: '对话前缀变化',
  compacted: '上下文已压缩'
}

function missCauseLabel(x) {
  const s = typeof x === 'string' ? x : (x && typeof x.name === 'string' ? x.name : '')
  if (!s) return ''
  return MISS_CAUSE_LABEL[s] || MISS_CAUSE_LABEL[s.toLowerCase()] || s
}

function missCauseText(c) {
  if (!c) return undefined
  if (typeof c === 'string') return missCauseLabel(c) || undefined
  const list = Array.isArray(c) ? c : Array.isArray(c.causes) ? c.causes : null
  if (list) {
    const parts = []
    for (let i = 0; i < list.length; i++) {
      const label = missCauseLabel(list[i])
      if (label) parts.push(label)
    }
    if (parts.length) return parts.join('、')
  }
  return missCauseLabel(c) || undefined
}

async function refreshUsage($) {
  try {
    const u = await $.session.usage({ breakdown: 'summary' })
    const ctx = u && u.context ? u.context : null
    const bd = ctx && ctx.breakdown ? ctx.breakdown : null
    native = {
      fetchedAt: Date.now(),
      tokens: ctx ? ctx.tokens : undefined,
      window: ctx ? ctx.window : undefined,
      percent: ctx ? ctx.percent : undefined,
      rawMaxTokens: bd ? bd.rawMaxTokens : undefined,
      maxTokens: bd ? bd.maxTokens : undefined,
      totalTokens: bd ? bd.totalTokens : undefined,
      percentage: bd ? bd.percentage : undefined,
      threshold: bd ? bd.autoCompactThreshold : undefined,
      autoCompactOn: bd ? bd.isAutoCompactEnabled : undefined,
      categories: bd && Array.isArray(bd.categories)
        ? bd.categories.map(function (c) {
            return { id: c.id, name: c.name, tokens: c.tokens, kind: c.kind, isDeferred: c.isDeferred }
          })
        : [],
      apiUsage: bd && bd.apiUsage
        ? {
            input: num0(bd.apiUsage.input_tokens),
            output: num0(bd.apiUsage.output_tokens),
            read: num0(bd.apiUsage.cache_read_input_tokens),
            write: num0(bd.apiUsage.cache_creation_input_tokens)
          }
        : null,
      promptCache: u && u.promptCache
        ? {
            isWarm: u.promptCache.isWarm,
            ttl: u.promptCache.ttl,
            expiresAt: u.promptCache.expiresAt,
            recacheTokens: u.promptCache.recacheTokens,
            lastMissCauses: u.promptCache.lastMissCauses
          }
        : null,
      cost: u && u.cost ? u.cost.usd : undefined,
      rateLimits: u && Array.isArray(u.rateLimits)
        ? u.rateLimits.map(function (r) {
            return { kind: r.kind, percentUsed: firstNumber(r.percentUsed, r.usedPercentage), resetsAt: r.resetsAt }
          })
        : []
    }
    nativeError = null
  } catch (err) {
    nativeError = cleanError(err)
  }
}

async function readBridge($) {
  if (!bridgePath) return
  try {
    const exists = await $.fs.exists(bridgePath)
    if (!exists) {
      bridge = null
      bridgeError = null
      return
    }
    const text = await $.fs.read(bridgePath)
    if (typeof text !== 'string' || text.length === 0) return
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') {
      bridge = parsed
      bridgeError = null
    }
  } catch (err) {
    bridgeError = cleanError(err)
  }
}

async function refreshAll($) {
  await refreshUsage($)
  await readBridge($)
}

async function tick($) {
  ticks += 1
  await readBridge($)
  if (ticks % 5 === 0) await refreshUsage($)
  try {
    $.ui.invalidate('ui.render')
  } catch (err) {
    // redraw is best-effort
  }
}

function derive(now) {
  const b = native
  const br = bridge
  const bw = br && br.context_window && typeof br.context_window === 'object' ? br.context_window : null
  const tr = br && isNum(br.savedAt) ? br.savedAt : 0
  const nt = b && isNum(b.fetchedAt) ? b.fetchedAt : 0

  const compactWindow = firstNumber(b && b.rawMaxTokens, settingWindow, b && b.window, bw && bw.context_window_size)
  const autoCompactOn = b && typeof b.autoCompactOn === 'boolean' ? b.autoCompactOn : undefined
  let threshold = firstNumber(b && b.threshold)
  if (threshold === undefined && compactWindow !== undefined && autoCompactOn !== false) {
    threshold = compactWindow > FALLBACK_BUFFER ? compactWindow - FALLBACK_BUFFER : undefined
  }

  let buffer = undefined
  if (b && Array.isArray(b.categories)) {
    for (let i = 0; i < b.categories.length; i++) {
      const c = b.categories[i]
      if (c && (c.id === 'autocompact_buffer' || c.kind === 'buffer')) {
        buffer = firstNumber(c.tokens)
        break
      }
    }
  }
  if (buffer === undefined && threshold !== undefined && compactWindow !== undefined) {
    buffer = compactWindow - threshold
  }

  let used = firstNumber(b && b.tokens)
  let usedIsEstimate = false
  const bridgeUsed = firstNumber(bw && bw.total_input_tokens)
  if (bridgeUsed !== undefined && bridgeUsed > 0 && tr >= nt) used = bridgeUsed
  if (used === undefined) {
    used = firstNumber(b && b.totalTokens, bridgeUsed)
    if (used !== undefined) usedIsEstimate = true
  }

  let pct = undefined
  if (used !== undefined && compactWindow !== undefined && compactWindow > 0) pct = (used / compactWindow) * 100
  if (pct === undefined) pct = firstNumber(b && b.percentage, bw && bw.used_percentage)

  const pc = br && br.prompt_cache && typeof br.prompt_cache === 'object' ? br.prompt_cache : null
  const nc = b && b.promptCache ? b.promptCache : null
  const cacheObserved = pc && typeof pc.caching_observed === 'boolean' ? pc.caching_observed : undefined

  const cu = bw && bw.current_usage && typeof bw.current_usage === 'object' ? bw.current_usage : null
  let api = null
  if (cu && (isNum(cu.input_tokens) || isNum(cu.cache_read_input_tokens) || isNum(cu.cache_creation_input_tokens))) {
    api = {
      input: num0(cu.input_tokens),
      output: num0(cu.output_tokens),
      read: num0(cu.cache_read_input_tokens),
      write: num0(cu.cache_creation_input_tokens)
    }
  } else if (b && b.apiUsage) {
    api = b.apiUsage
  }
  const lastTotal = api ? api.input + api.read + api.write : 0
  const hasApiCacheTokens = !!api && (api.read > 0 || api.write > 0)
  const lastHit = hasApiCacheTokens && lastTotal > 0 ? api.read / lastTotal : undefined

  const sessionHit = pc && isNum(pc.hit_ratio) ? pc.hit_ratio : undefined
  // Used only to classify "provider never reported cache tokens" below.
  // Provider TTL is not displayed: it differs per provider (DeepSeek keeps
  // prefixes for hours to days, Anthropic defaults to 5 minutes) and the
  // status JSON only carries a generic guess.
  const warm = pc && typeof pc.warm === 'boolean' ? pc.warm : (nc && typeof nc.isWarm === 'boolean' ? nc.isWarm : undefined)
  const requests = pc && isNum(pc.requests) ? pc.requests : undefined
  const misses = pc && isNum(pc.misses) ? pc.misses : undefined
  const cacheWriteTokens = pc && isNum(pc.cache_write_tokens) ? pc.cache_write_tokens : undefined
  const missRecacheTokens = pc && isNum(pc.miss_recache_tokens) ? pc.miss_recache_tokens : undefined
  const lastMissCause = missCauseText(pc && pc.last_miss_cause)
  const recache = firstNumber(pc && pc.recache_tokens_if_cold, nc && nc.recacheTokens)

  let cacheState
  if (cacheObserved === false) cacheState = 'unreported'
  else if (sessionHit !== undefined || lastHit !== undefined) cacheState = 'reported'
  else if (cacheObserved === true) cacheState = 'reported'
  else if (api && lastTotal > 0 && !hasApiCacheTokens && warm !== true) cacheState = 'unreported'
  else cacheState = 'pending'

  const cost = firstNumber(br && br.cost && br.cost.total_cost_usd, b && b.cost)
  const branch = br && br.workspace && typeof br.workspace.git_branch === 'string' && br.workspace.git_branch ? br.workspace.git_branch : undefined
  const modelFromBridge = br && br.model ? (br.model.display_name || br.model.id) : undefined
  const effort = br && br.effort && typeof br.effort.level === 'string' ? br.effort.level : undefined
  const sessionName = br && typeof br.session_name === 'string' && br.session_name ? br.session_name : undefined

  const rateLimits = []
  const rl = br && br.rate_limits && typeof br.rate_limits === 'object' ? br.rate_limits : null
  if (rl) {
    if (rl.five_hour && isNum(rl.five_hour.used_percentage)) rateLimits.push({ label: '5小时', percent: rl.five_hour.used_percentage })
    if (rl.seven_day && isNum(rl.seven_day.used_percentage)) rateLimits.push({ label: '7天', percent: rl.seven_day.used_percentage })
    if (rl.spend_limit && isNum(rl.spend_limit.used_percentage)) rateLimits.push({ label: '额度', percent: rl.spend_limit.used_percentage })
  }
  if (!rateLimits.length && b && Array.isArray(b.rateLimits)) {
    for (let i = 0; i < b.rateLimits.length; i++) {
      const r = b.rateLimits[i]
      if (!r || !isNum(r.percentUsed)) continue
      const k = String(r.kind || '')
      const label = k === 'five_hour' ? '5小时' : k === 'seven_day' ? '7天' : k === 'spend_limit' ? '额度' : k
      if (label) rateLimits.push({ label: label, percent: r.percentUsed })
    }
  }

  return {
    model: modelFromBridge || modelName || 'model',
    effort: effort,
    sessionName: sessionName,
    used: used,
    usedIsEstimate: usedIsEstimate,
    window: compactWindow,
    pct: pct,
    threshold: threshold,
    buffer: buffer,
    autoCompactOn: autoCompactOn,
    cacheState: cacheState,
    api: api,
    lastHit: lastHit,
    sessionHit: sessionHit,
    requests: requests,
    misses: misses,
    cacheWriteTokens: cacheWriteTokens,
    missRecacheTokens: missRecacheTokens,
    lastMissCause: lastMissCause,
    recache: recache,
    categories: b && Array.isArray(b.categories) ? b.categories : [],
    cost: cost,
    branch: branch,
    rateLimits: rateLimits,
    error: nativeError || bridgeError || null
  }
}

function fmtCompactTokens(n) {
  if (!isNum(n)) return '--'
  const a = Math.abs(n)
  if (a >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'
  if (a >= 1e4) return Math.round(n / 1e3) + 'k'
  if (a >= 1000) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k'
  return String(Math.round(n))
}

function fmtCost(usd) {
  if (!isNum(usd)) return '--'
  return '$' + (usd < 1 ? usd.toFixed(3) : usd.toFixed(2))
}

const CATEGORY_SHORT = {
  system_prompt: '系统',
  system_tools: '工具',
  mcp_tools: 'MCP',
  mcp_instructions: 'MCP',
  custom_agents: '代理',
  memory_files: '记忆',
  skills: '技能',
  messages: '消息'
}

const CATEGORY_FULL = {
  system_prompt: '系统提示',
  system_tools: '系统工具',
  mcp_tools: 'MCP 工具',
  mcp_instructions: 'MCP 说明',
  custom_agents: '自定义代理',
  memory_files: '记忆文件',
  skills: '技能',
  messages: '对话消息'
}

function categoryKindOf(c) {
  if (!c) return 'used'
  if (c.isDeferred || c.kind === 'deferred') return 'deferred'
  const id = String(c.id || '')
  const name = String(c.name || '').toLowerCase()
  if (c.kind === 'free' || id === 'free_space' || name.indexOf('free') >= 0) return 'free'
  if (c.kind === 'buffer' || id.indexOf('buffer') >= 0 || name.indexOf('buffer') >= 0) return 'buffer'
  return 'used'
}

function categoryShortName(c) {
  const id = String((c && c.id) || '')
  if (CATEGORY_SHORT[id]) return CATEGORY_SHORT[id]
  const name = String((c && c.name) || '')
  const low = name.toLowerCase()
  if (low.indexOf('system prompt') >= 0) return '系统'
  if (low.indexOf('system tool') >= 0) return '工具'
  if (low.indexOf('mcp') >= 0) return 'MCP'
  if (low.indexOf('agent') >= 0) return '代理'
  if (low.indexOf('memory') >= 0) return '记忆'
  if (low.indexOf('skill') >= 0) return '技能'
  if (low.indexOf('message') >= 0) return '消息'
  return truncate(name, 7) || '其它'
}

function categoryFullName(c) {
  const id = String((c && c.id) || '')
  if (CATEGORY_FULL[id]) return CATEGORY_FULL[id]
  const k = categoryKindOf(c)
  if (k === 'free') return '剩余空间'
  if (k === 'buffer') return '压缩预留'
  const name = String((c && c.name) || '')
  const low = name.toLowerCase()
  if (low.indexOf('system prompt') >= 0) return '系统提示'
  if (low.indexOf('system tool') >= 0) return '系统工具'
  if (low.indexOf('mcp') >= 0) return 'MCP 工具'
  if (low.indexOf('agent') >= 0) return '自定义代理'
  if (low.indexOf('memory') >= 0) return '记忆文件'
  if (low.indexOf('skill') >= 0) return '技能'
  if (low.indexOf('message') >= 0) return '对话消息'
  return name || id || '其它'
}

function packSummary(items, width) {
  const parts = []
  let len = 0
  for (let i = 0; i < items.length; i++) {
    const piece = items[i].label + ' ' + fmtCompactTokens(items[i].tokens)
    const addLen = (parts.length ? 1 : 0) + dispWidth(piece)
    const rest = items.length - i - 1
    const reserve = rest > 0 ? 3 : 0
    if (len + addLen + reserve > width) {
      if (parts.length === 0) return truncate(piece + (rest > 0 ? ' +' + rest : ''), width)
      return truncate(parts.join('·') + ' +' + (items.length - i), width)
    }
    parts.push(piece)
    len += addLen
  }
  return parts.join('·')
}

function effortLabel(v) {
  const map = { none: '无', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' }
  const k = String(v || '').toLowerCase()
  return map[k] || String(v)
}

function buildTree(E, e) {
  const Box = E.Box
  const Text = E.Text
  const placement = (e && e.props && e.props.placement) || 'dock'
  const cols = Math.max(16, Math.floor((e && e.props && e.props.bodyColumns) || 34))
  const d = derive(Date.now())
  const compact = placement === 'inline' || placement === 'widget'
  const children = []

  function add(text, props) {
    const p = Object.assign({ children: [truncate(String(text), cols)], wrap: 'truncate-end' }, props || {})
    children.push(Text(p))
  }

  function sep() {
    children.push(Text({ children: ['─'.repeat(Math.max(4, Math.min(cols, 40)))], color: 'subtle', dimColor: true }))
  }

  if (compact) buildCompact(add, d, cols)
  else buildFull(add, sep, d, cols)

  return Box({ flexDirection: 'column', children })
}

// Full layout: docked beside the transcript, or the full-window seat.
function buildFull(add, sep, d, cols) {
  // Header
  add(d.model, { bold: true, color: 'text' })
  const sub = []
  if (d.effort) sub.push('推理强度 ' + effortLabel(d.effort))
  if (d.sessionName) sub.push(d.sessionName)
  if (sub.length) add(sub.join(' · '), { color: 'subtle', dimColor: true })
  sep()

  // Context fill
  if (d.used !== undefined) {
    const pctColor = d.pct === undefined ? 'text' : d.pct >= 90 ? 'error' : d.pct >= 75 ? 'warning' : 'success'
    add('上下文  ' + fmtPct(d.pct), { bold: true, color: pctColor })
    add(fmtTokens(d.used) + ' / ' + fmtTokens(d.window) + (d.usedIsEstimate ? '（估算）' : ''))
    add(progressBar(d.window > 0 ? d.used / d.window : undefined, Math.max(8, Math.min(cols, 30))), { color: pctColor })
  } else {
    add('上下文  --', { bold: true })
    add('等待首次响应', { dimColor: true, color: 'subtle' })
  }
  if (d.threshold !== undefined) {
    add('自动压缩 ' + fmtTokens(d.threshold) + (d.buffer !== undefined ? ' · 预留 ' + fmtTokens(d.buffer) : ''), { dimColor: true, color: 'subtle' })
  } else if (d.autoCompactOn === false) {
    add('自动压缩：已关闭', { dimColor: true, color: 'subtle' })
  }

  // Cache (provider TTL is intentionally not displayed; see derive())
  if (d.cacheState === 'unreported') {
    add('缓存未上报', { bold: true, color: 'subtle' })
    add('服务商未返回缓存 token', { dimColor: true, color: 'subtle' })
    if (d.recache !== undefined) add('若未命中，重建缓存约 ' + fmtTokens(d.recache), { dimColor: true, color: 'subtle' })
  } else if (d.cacheState === 'reported') {
    const mainHit = d.sessionHit !== undefined ? d.sessionHit : d.lastHit
    if (mainHit !== undefined) {
      const hitColor = mainHit >= 0.8 ? 'success' : mainHit >= 0.5 ? 'warning' : 'error'
      add('缓存命中 ' + (mainHit * 100).toFixed(1) + '%' + (d.sessionHit === undefined ? '（最近）' : ''), { bold: true, color: hitColor })
    } else {
      add('缓存命中 --', { bold: true, color: 'subtle' })
      add('暂无缓存数据', { dimColor: true, color: 'subtle' })
    }
    if (d.api && (d.api.read > 0 || d.api.write > 0 || d.api.input > 0)) {
      add('读取 ' + fmtTokens(d.api.read) + '  写入 ' + fmtTokens(d.api.write))
      add('新增 ' + fmtTokens(d.api.input) + '  输出 ' + fmtTokens(d.api.output))
    }
    if (d.sessionHit !== undefined && d.lastHit !== undefined && Math.abs(d.sessionHit - d.lastHit) > 0.0005) {
      add('最近一次 ' + (d.lastHit * 100).toFixed(1) + '%', { dimColor: true, color: 'subtle' })
    }
    const meta = []
    if (d.requests !== undefined) meta.push('请求 ' + d.requests)
    if (d.misses !== undefined) meta.push('未命中 ' + d.misses)
    if (d.cacheWriteTokens !== undefined) meta.push('缓存写 ' + fmtTokens(d.cacheWriteTokens))
    if (meta.length) add(meta.join(' · '), { dimColor: true, color: 'subtle' })
    if (d.lastMissCause) add('未命中原因：' + d.lastMissCause, { dimColor: true, color: 'subtle' })
  } else {
    add('缓存', { bold: true })
    add('等待首次响应', { dimColor: true, color: 'subtle' })
    if (d.recache !== undefined) add('若未命中，重建缓存约 ' + fmtTokens(d.recache), { dimColor: true, color: 'subtle' })
  }

  // Breakdown
  if (d.categories && d.categories.length) {
    add('上下文构成', { bold: true, color: 'subtle' })
    for (let i = 0; i < d.categories.length; i++) {
      const c = d.categories[i]
      if (!c || c.isDeferred) continue
      const tok = fmtTokens(c.tokens)
      const nameW = Math.max(4, cols - dispWidth(tok) - 1)
      const name = truncate(categoryFullName(c), nameW)
      const gap = Math.max(1, cols - dispWidth(name) - dispWidth(tok))
      const k = categoryKindOf(c)
      add(name + ' '.repeat(gap) + tok, k === 'free' || k === 'buffer' ? { dimColor: true, color: 'subtle' } : undefined)
    }
  }

  // Footer
  sep()
  if (d.cost !== undefined && d.cost > 0) {
    add('预估费用 ≈ ' + fmtCost(d.cost), { dimColor: true, color: 'subtle' })
  }
  if (d.rateLimits.length) {
    const parts = []
    for (let i = 0; i < d.rateLimits.length; i++) parts.push(d.rateLimits[i].label + ' ' + fmtPct(d.rateLimits[i].percent))
    add(parts.join('  '), { dimColor: true, color: 'subtle' })
  }
  if (d.branch) add('分支 ' + d.branch, { dimColor: true, color: 'subtle' })
  if (d.error) add('错误：' + d.error, { dimColor: true, color: 'warning' })
}

// Compact layout: seated inline above the prompt (or as a widget). Six rows.
function buildCompact(add, d, cols) {
  add(d.model, { bold: true, color: 'text' })

  // Context line
  if (d.used !== undefined) {
    const pctColor = d.pct === undefined ? 'text' : d.pct >= 90 ? 'error' : d.pct >= 75 ? 'warning' : 'success'
    const usedTxt = (d.usedIsEstimate ? '~' : '') + fmtCompactTokens(d.used) + '/' + fmtCompactTokens(d.window)
    const thTxt = d.threshold !== undefined ? ' 压缩' + fmtCompactTokens(d.threshold) : ''
    const prefix = '上下文 ' + fmtPct(d.pct) + ' '
    const withTh = ' ' + usedTxt + thTxt
    const withoutTh = ' ' + usedTxt
    const roomTh = cols - dispWidth(prefix) - dispWidth(withTh)
    const roomNo = cols - dispWidth(prefix) - dispWidth(withoutTh)
    let line
    if (thTxt && roomTh >= 8) {
      line = prefix + progressBar(d.window > 0 ? d.used / d.window : undefined, Math.min(16, roomTh)) + withTh
    } else if (roomNo >= 8) {
      line = prefix + progressBar(d.window > 0 ? d.used / d.window : undefined, Math.min(16, roomNo)) + withoutTh
    } else if (thTxt && roomTh >= 4) {
      line = prefix + progressBar(d.window > 0 ? d.used / d.window : undefined, Math.min(16, roomTh)) + withTh
    } else {
      line = prefix + usedTxt + thTxt
    }
    add(line, { bold: true, color: pctColor })
  } else {
    add('上下文 --', { bold: true, color: 'subtle' })
  }

  // Cache line (no TTL / warm / expired wording)
  if (d.cacheState === 'unreported') {
    add('缓存  未上报', { dimColor: true, color: 'subtle' })
  } else if (d.cacheState === 'pending') {
    add('缓存  等待首次响应', { dimColor: true, color: 'subtle' })
  } else {
    const mainHit = d.sessionHit !== undefined ? d.sessionHit : d.lastHit
    let line = '缓存  '
    let color = 'subtle'
    if (mainHit !== undefined) {
      line += (mainHit * 100).toFixed(1) + '%' + (d.sessionHit === undefined ? '（最近）' : '')
      color = mainHit >= 0.8 ? 'success' : mainHit >= 0.5 ? 'warning' : 'error'
      if (d.sessionHit !== undefined && d.lastHit !== undefined && Math.abs(d.sessionHit - d.lastHit) > 0.0005) {
        const extra = ' · 最近 ' + (d.lastHit * 100).toFixed(1) + '%'
        if (dispWidth(line) + dispWidth(extra) <= cols) line += extra
      }
    } else {
      line += '--'
    }
    add(line, { color: color })
  }

  // Breakdown summary: two lines (used items, then free + buffer + cost)
  const cats = Array.isArray(d.categories) ? d.categories : []
  const usedItems = []
  let freeT = undefined
  let bufT = undefined
  for (let i = 0; i < cats.length; i++) {
    const c = cats[i]
    const k = categoryKindOf(c)
    if (k === 'deferred') continue
    if (k === 'free') { if (isNum(c.tokens)) freeT = c.tokens; continue }
    if (k === 'buffer') { if (isNum(c.tokens)) bufT = c.tokens; continue }
    if (isNum(c.tokens) && c.tokens > 0) usedItems.push({ label: categoryShortName(c), tokens: c.tokens })
  }
  if (bufT === undefined) bufT = d.buffer
  if (freeT === undefined && d.window !== undefined && d.used !== undefined) {
    const f = d.window - d.used - (bufT !== undefined ? bufT : 0)
    if (f >= 0) freeT = f
  }
  if (usedItems.length) {
    add(packSummary(usedItems, cols))
  } else if (d.used !== undefined) {
    add('已用 ' + (d.usedIsEstimate ? '~' : '') + fmtCompactTokens(d.used), { dimColor: true, color: 'subtle' })
  } else {
    add('暂无构成数据', { dimColor: true, color: 'subtle' })
  }
  const rest = []
  if (freeT !== undefined) rest.push('剩余 ' + fmtCompactTokens(freeT))
  if (bufT !== undefined) rest.push('预留 ' + fmtCompactTokens(bufT))
  if (d.cost !== undefined && d.cost > 0) rest.push(fmtCost(d.cost))
  add(rest.length ? rest.join(' · ') : ' ', { dimColor: true, color: 'subtle' })

  if (d.error) add('错误：' + d.error, { dimColor: true, color: 'warning' })
  add('/ctx-panel 开关 · /tui fullscreen', { dimColor: true, color: 'subtle' })
}

export function register(on) {
  // Session start: register commands, resolve the bridge file, read data, auto-open the pane.
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: 'ctx-panel',
        description: '打开或关闭上下文侧栏',
        immediate: true
      })
    } catch (err) {
      nativeError = cleanError(err)
    }
    try {
      await $.command.register({
        name: 'ctx-doctor',
        description: '显示上下文侧栏诊断快照（不调用模型）',
        immediate: true
      })
    } catch (err) {
      // diagnostic command only
    }
    try {
      sessionId = await $.session.id()
      let home = ''
      try { home = await $.env.get('USERPROFILE') } catch (err) { home = '' }
      if (!home) { try { home = await $.env.get('HOME') } catch (err) { home = '' } }
      if (!home && typeof process !== 'undefined' && process.env) home = process.env.USERPROFILE || process.env.HOME || ''
      home = String(home || '').replace(/\\/g, '/').replace(/\/+$/, '')
      bridgePath = home
        ? home + '/.claude/cc-sidebar/sessions/' + String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_') + '.json'
        : null
      try {
        modelName = await $.session.model()
      } catch (err) {
        modelName = ''
      }
      try {
        const w = await $.settings.read({ key: 'autoCompactWindow' })
        if (isNum(w) && w > 0) settingWindow = w
      } catch (err) {
        // settings key is optional
      }
    } catch (err) {
      bridgePath = null
    }

    await refreshAll($)

    if (e && e.isInteractive) {
      try {
        const p = await $.ui.open({ id: PANE, title: PANE_TITLE, columns: 36, rows: 8 })
        placed = p && typeof p === 'object' ? p : null
      } catch (err) {
        placed = { isPlaced: false, reason: cleanError(err) }
      }
    }

    try {
      timer = $.clock.every(1000, async () => {
        await tick($)
      })
    } catch (err) {
      // no timer: updates still happen on session.measure / turn.complete
    }
    return next(e)
  })

  // /ctx-panel: open or close the pane.
  on('command.run', { command: 'ctx-panel' }, async ($) => {
    try {
      await refreshAll($)
      const panes = await $.ui.panes()
      // A pane opened on start may be waiting undrawn (terminal too narrow).
      // Typing /ctx-panel is a request from the person, so it should place that
      // pane at any width instead of closing it.
      const existing = Array.isArray(panes)
        ? panes.filter(function (p) { return p && p.id === PANE })[0]
        : undefined
      if (existing && existing.isPlaced !== false) {
        await $.ui.close({ id: PANE })
        placed = null
        return {}
      }
      const p = await $.ui.open({ id: PANE, title: PANE_TITLE, columns: 36, rows: 8 })
      placed = p && typeof p === 'object' ? p : null
      if (p && p.isPlaced === false) {
        return {
          isTextDisplayOnly: true,
          text: '侧栏暂未显示：' + String(p.reason || '终端太窄') + ' — 请拉宽终端或使用 /tui fullscreen'
        }
      }
      return {}
    } catch (err) {
      return { isTextDisplayOnly: true, text: '上下文侧栏：' + cleanError(err) }
    }
  })

  // /ctx-doctor: local snapshot for troubleshooting.
  on('command.run', { command: 'ctx-doctor' }, async ($) => {
    await refreshAll($)
    const snap = {
      sessionId: sessionId,
      bridgePath: bridgePath,
      model: modelName,
      placed: placed,
      settingWindow: settingWindow,
      nativeError: nativeError,
      bridgeError: bridgeError,
      native: native,
      bridge: bridge
        ? {
            savedAt: bridge.savedAt,
            model: bridge.model,
            version: bridge.version,
            context_window: bridge.context_window,
            prompt_cache: bridge.prompt_cache,
            cost: bridge.cost,
            rate_limits: bridge.rate_limits,
            workspace: bridge.workspace
              ? { git_branch: bridge.workspace.git_branch, current_dir: bridge.workspace.current_dir }
              : undefined
          }
        : null
    }
    return { isTextDisplayOnly: true, text: JSON.stringify(snap, null, 2) }
  })

  // Live usage changes after each main-thread response / rate-limit move.
  on('session.measure', async ($, e, next) => {
    await refreshUsage($)
    try {
      $.ui.invalidate('ui.render')
    } catch (err) {
      // redraw is best-effort
    }
    return next(e)
  })

  // After a turn, refresh both native usage and the statusLine snapshot.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    await refreshAll($)
    try {
      $.ui.invalidate('ui.render')
    } catch (err) {
      // redraw is best-effort
    }
    return result
  })

  // Draw the pane.
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (!e || e.requestId !== PANE) return next(e)
    try {
      const E = $.ui.resolve(e)
      return buildTree(E, e)
    } catch (err) {
      const E = $.ui.resolve(e)
      const cols = Math.max(16, Math.floor((e && e.props && e.props.bodyColumns) || 34))
      return E.Text({ children: [truncate('上下文侧栏出错：' + cleanError(err), cols)], color: 'error' })
    }
  })
}
