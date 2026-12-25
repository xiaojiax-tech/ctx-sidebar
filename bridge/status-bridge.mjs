// ctx-sidebar statusLine bridge.
// Claude Code pipes its statusLine JSON to this script on stdin.
// It writes a per-session snapshot for the ctx-sidebar mod and prints a compact
// one-line status. Local only: no network, no model calls.

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const SESSION_DIR = path.join(os.homedir(), '.claude', 'cc-sidebar', 'sessions')
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

async function readStdin() {
  let raw = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) raw += chunk
  return raw
}

function fmtTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '--'
  const a = Math.abs(n)
  if (a >= 1e6) return (n / 1e6).toFixed(2).replace(/\.?0+$/, '') + 'M'
  if (a >= 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k'
  if (a >= 1000) return (n / 1e3).toFixed(2).replace(/\.?0+$/, '') + 'k'
  return String(Math.round(n))
}

function statusLine(data) {
  const parts = []
  const cw = data && data.context_window ? data.context_window : null
  if (cw && typeof cw.used_percentage === 'number' && Number.isFinite(cw.used_percentage)) {
    const p = cw.used_percentage
    parts.push('ctx ' + (p > 0 && p < 10 ? p.toFixed(1) : p.toFixed(0)) + '%')
  } else if (cw && typeof cw.total_input_tokens === 'number' && cw.total_input_tokens > 0) {
    parts.push('ctx ' + fmtTokens(cw.total_input_tokens))
  }
  const pc = data && data.prompt_cache ? data.prompt_cache : null
  if (pc && pc.caching_observed !== false && typeof pc.hit_ratio === 'number' && Number.isFinite(pc.hit_ratio)) {
    parts.push('cache ' + (pc.hit_ratio * 100).toFixed(1) + '%')
  }
  return parts.join(' · ')
}

function pruneOld() {
  try {
    const now = Date.now()
    for (const name of fs.readdirSync(SESSION_DIR)) {
      if (!name.endsWith('.json')) continue
      const full = path.join(SESSION_DIR, name)
      try {
        const st = fs.statSync(full)
        if (now - st.mtimeMs > MAX_AGE_MS) fs.unlinkSync(full)
      } catch (err) {
        // ignore one unreadable entry
      }
    }
  } catch (err) {
    // directory may not exist yet
  }
}

async function main() {
  let data = null
  try {
    const raw = (await readStdin()).trim()
    if (!raw) return
    data = JSON.parse(raw)
  } catch (err) {
    return
  }
  if (!data || typeof data !== 'object') return

  try {
    const sid = String(data.session_id || 'default').replace(/[^A-Za-z0-9_-]/g, '_')
    fs.mkdirSync(SESSION_DIR, { recursive: true })
    const record = Object.assign({}, data, { savedAt: Date.now() })
    const target = path.join(SESSION_DIR, sid + '.json')
    const tmp = target + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(record), 'utf8')
    fs.renameSync(tmp, target)
    if (Math.random() < 0.02) pruneOld()
  } catch (err) {
    // never break the status line
  }

  try {
    const line = statusLine(data)
    if (line) process.stdout.write(line + '\n')
  } catch (err) {
    // never break the status line
  }
}

main()
