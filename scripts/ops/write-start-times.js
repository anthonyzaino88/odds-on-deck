#!/usr/bin/env node
/**
 * Read-only Game start times for the Windows ops laptop.
 *
 * CLI:
 *   node scripts/ops/write-start-times.js --out <path> [--date YYYY-MM-DD]
 *   node scripts/ops/write-start-times.js --self-test
 *
 * --out is required except for --self-test. --date defaults to today in
 * America/New_York. Writes JSON atomically (temp file, then rename).
 * Selects Game rows whose UTC start falls on that ET calendar day.
 * Excludes cancelled / postponed games. Never writes to the database.
 *
 * Laptop:
 *   node scripts/ops/write-start-times.js --out "C:\Users\joann\Desktop\odds on deck admin\inbox\start-times.json"
 */

import { config } from 'dotenv'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createScriptSupabaseClient } from '../../lib/supabase-script-client.js'
import { parseRecordInstant } from '../../lib/parse-record-instant.js'

const ET = 'America/New_York'
const SPORTS = new Set(['nfl', 'nhl', 'mlb'])
const EXCLUDED_STATUS = new Set([
  'cancelled',
  'canceled',
  'postponed',
  'status_cancelled',
  'status_canceled',
  'status_postponed',
])
const PAGE_SIZE = 1000
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
config({ path: path.join(repoRoot, '.env.local'), quiet: true })

export function parseStartTimesArgs(argv = []) {
  const out = {
    out: null,
    date: null,
    selfTest: false,
    help: false,
    unknown: [],
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i])
    if (arg === '--self-test') {
      out.selfTest = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      out.help = true
      continue
    }
    if (arg === '--out' || arg.startsWith('--out=')) {
      const value = arg === '--out' ? argv[i + 1] : arg.slice('--out='.length)
      if (arg === '--out') i += 1
      if (!value || String(value).startsWith('-')) {
        out.unknown.push('--out')
        continue
      }
      out.out = String(value)
      continue
    }
    if (arg === '--date' || arg.startsWith('--date=')) {
      const value = arg === '--date' ? argv[i + 1] : arg.slice('--date='.length)
      if (arg === '--date') i += 1
      if (!value || String(value).startsWith('-')) {
        out.unknown.push('--date')
        continue
      }
      out.date = String(value)
      continue
    }
    out.unknown.push(arg)
  }
  return out
}

export function etParts(date) {
  const instant = date instanceof Date ? date : new Date(date)
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: ET,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = {}
  for (const part of fmt.formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  let hour = parts.hour || '00'
  if (hour === '24') hour = '00'
  return {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    hour,
    minute: parts.minute,
    second: parts.second,
    date: `${parts.year}-${parts.month}-${parts.day}`,
  }
}

export function etTodayKey(now = new Date()) {
  return etParts(now).date
}

export function addCalendarDay(dayKey) {
  const match = String(dayKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!match) return null
  const utc = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1))
  return utc.toISOString().slice(0, 10)
}

export function etMidnightUtc(dayKey) {
  const key = String(dayKey || '')
  if (!DAY_RE.test(key)) return null
  for (const offset of ['-04:00', '-05:00']) {
    const candidate = new Date(`${key}T00:00:00.000${offset}`)
    if (Number.isNaN(candidate.getTime())) continue
    if (etParts(candidate).date === key) return candidate
  }
  return new Date(`${key}T05:00:00.000Z`)
}

export function etDayUtcWindow(dayKey) {
  const start = etMidnightUtc(dayKey)
  const next = addCalendarDay(dayKey)
  const end = next ? etMidnightUtc(next) : null
  if (!start || !end) return null
  return {
    start,
    end,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  }
}

export function formatStartEt(date) {
  const instant = date instanceof Date ? date : parseRecordInstant(date)
  if (!instant) return null
  const parts = etParts(instant)
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  )
  const offsetMin = Math.round((asUtc - instant.getTime()) / 60000)
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  const oh = String(Math.floor(abs / 60)).padStart(2, '0')
  const om = String(abs % 60).padStart(2, '0')
  return `${parts.date}T${parts.hour}:${parts.minute}:${parts.second}${sign}${oh}:${om}`
}

export function isExcludedGameStatus(status) {
  const token = String(status || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
  return EXCLUDED_STATUS.has(token)
}

export function gameToStartRow(game) {
  const sport = String(game?.sport || '').trim().toLowerCase()
  if (!SPORTS.has(sport)) return null
  if (isExcludedGameStatus(game?.status)) return null
  const start = parseRecordInstant(game?.date)
  if (!start) return null
  const startET = formatStartEt(start)
  if (!startET) return null
  return { sport, startET, startMs: start.getTime() }
}

export function buildStartTimesPayload(games, { dayKey, now = new Date() } = {}) {
  const rows = (games || [])
    .map(gameToStartRow)
    .filter(Boolean)
    .sort((a, b) => a.startMs - b.startMs || a.sport.localeCompare(b.sport))
  return {
    dayKey,
    timeZone: ET,
    writtenAt: now.toISOString(),
    games: rows.map(({ sport, startET }) => ({ sport, startET })),
  }
}

export function atomicWriteJson(filePath, payload) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  )
  const body = `${JSON.stringify(payload, null, 2)}\n`
  fs.writeFileSync(tmp, body, 'utf8')
  try {
    fs.renameSync(tmp, filePath)
  } catch (err) {
    if (err && (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EACCES')) {
      fs.rmSync(filePath, { force: true })
      fs.renameSync(tmp, filePath)
    } else {
      try { fs.rmSync(tmp, { force: true }) } catch { /* tmp may already be gone */ }
      throw err
    }
  }
}

function assertSelf(condition, reason) {
  if (!condition) {
    const error = new Error(reason)
    error.reason = reason
    throw error
  }
}

export function runSelfTest() {
  const est = etDayUtcWindow('2026-01-15')
  assertSelf(est, 'est-window')
  assertSelf(est.startIso === '2026-01-15T05:00:00.000Z', 'est-start')
  assertSelf(est.endIso === '2026-01-16T05:00:00.000Z', 'est-end')
  assertSelf(etParts(new Date('2026-01-16T04:59:59.000Z')).date === '2026-01-15', 'est-last')
  assertSelf(etParts(new Date('2026-01-16T05:00:00.000Z')).date === '2026-01-16', 'est-next')
  assertSelf(
    formatStartEt(new Date('2026-01-16T00:00:00.000Z')) === '2026-01-15T19:00:00-05:00',
    'est-offset',
  )

  const edt = etDayUtcWindow('2026-07-15')
  assertSelf(edt, 'edt-window')
  assertSelf(edt.startIso === '2026-07-15T04:00:00.000Z', 'edt-start')
  assertSelf(edt.endIso === '2026-07-16T04:00:00.000Z', 'edt-end')
  assertSelf(etParts(new Date('2026-07-16T03:59:59.000Z')).date === '2026-07-15', 'edt-last')
  assertSelf(etParts(new Date('2026-07-16T04:00:00.000Z')).date === '2026-07-16', 'edt-next')
  assertSelf(
    formatStartEt(new Date('2026-07-15T23:00:00.000Z')) === '2026-07-15T19:00:00-04:00',
    'edt-offset',
  )

  const inside = gameToStartRow({
    sport: 'nhl',
    date: '2026-01-16T00:00:00',
    status: 'scheduled',
  })
  assertSelf(inside && inside.startET === '2026-01-15T19:00:00-05:00', 'row-offset')
  assertSelf(gameToStartRow({ sport: 'nhl', date: '2026-01-16T00:00:00', status: 'postponed' }) == null, 'skip-ppd')
  assertSelf(gameToStartRow({ sport: 'nhl', date: '2026-01-16T00:00:00', status: 'cancelled' }) == null, 'skip-can')
  return { ok: true }
}

async function loadGamesForEtDay(supabase, window) {
  const rows = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('Game')
      .select('sport, date, status')
      .gte('date', window.startIso)
      .lt('date', window.endIso)
      .order('date', { ascending: true })
      .range(from, from + PAGE_SIZE - 1)
    if (error) {
      const fail = new Error('db')
      fail.reason = 'db'
      throw fail
    }
    rows.push(...(data || []))
    if (!data || data.length < PAGE_SIZE) break
  }
  return rows
}

function printOk(games, outPath) {
  process.stdout.write(`START_TIMES_STATUS=ok games=${games} out=${outPath}\n`)
}

function printError(reason) {
  const short = String(reason || 'error').replace(/[\r\n]+/g, ' ').slice(0, 80)
  process.stdout.write(`START_TIMES_STATUS=error reason=${short}\n`)
}

async function main(argv = process.argv.slice(2)) {
  const args = parseStartTimesArgs(argv)
  if (args.help) {
    process.stdout.write([
      'node scripts/ops/write-start-times.js --out <path> [--date YYYY-MM-DD]',
      'node scripts/ops/write-start-times.js --self-test',
      '',
    ].join('\n'))
    printOk(0, 'help')
    return 0
  }
  if (args.unknown.length) {
    printError('bad-args')
    return 1
  }
  if (args.selfTest) {
    runSelfTest()
    printOk(0, 'self-test')
    return 0
  }
  if (!args.out) {
    printError('missing-out')
    return 1
  }
  const dayKey = args.date || etTodayKey()
  if (!DAY_RE.test(dayKey)) {
    printError('bad-date')
    return 1
  }
  const window = etDayUtcWindow(dayKey)
  if (!window) {
    printError('bad-date')
    return 1
  }

  let supabase
  try {
    supabase = createScriptSupabaseClient()
  } catch {
    printError('db')
    return 1
  }

  let rows
  try {
    rows = await loadGamesForEtDay(supabase, window)
  } catch (err) {
    printError(err?.reason || 'db')
    return 1
  }

  const payload = buildStartTimesPayload(rows, { dayKey, now: new Date() })
  try {
    atomicWriteJson(path.resolve(args.out), payload)
  } catch {
    printError('write')
    return 1
  }
  printOk(payload.games.length, path.resolve(args.out))
  return 0
}

function invokedDirectly() {
  try {
    return path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  main().then((code) => {
    process.exit(code)
  }).catch(() => {
    printError('error')
    process.exit(1)
  })
}

export { main, ET }
