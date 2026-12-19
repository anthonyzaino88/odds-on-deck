/**
 * Local Path B archive writes (JSONL on the operator laptop / checkout).
 *
 * Default dirs (relative to the repo root / process.cwd()):
 *   research/archive/prop-lines
 *   research/archive/box-scores
 *   research/archive/box-scores/nfl   (NFL versioned box scores)
 *
 * Optional env overrides:
 *   ARCHIVE_PROP_LINES_DIR
 *   ARCHIVE_BOX_SCORES_DIR
 *   ARCHIVE_NFL_BOX_SCORES_DIR
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { canGradeFromGame } from './game-grade-eligibility.js'
import { filterClosingOddsForResearchArchive } from './closing-line.js'

export { filterClosingOddsForResearchArchive } from './closing-line.js'

export const PROP_LINES_PREFIX = 'prop-lines'
export const BOX_SCORES_PREFIX = 'box-scores'
export const NFL_INDEX_FILENAME = 'index.jsonl'

export const DEFAULT_PROP_LINES_REL = path.join('research', 'archive', 'prop-lines')
export const DEFAULT_BOX_SCORES_REL = path.join('research', 'archive', 'box-scores')
export const DEFAULT_NFL_BOX_SCORES_REL = path.join('research', 'archive', 'box-scores', 'nfl')

export class ArchiveWriteError extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.name = 'ArchiveWriteError'
    Object.assign(this, extra)
  }
}

/** Sidecar lock next to the target file. `wx` exclusive-create works on Windows and Linux. */
export const ARCHIVE_LOCK_STALE_MS = 5 * 60 * 1000
export const ARCHIVE_LOCK_WAIT_MS = 6 * 60 * 1000
export const ARCHIVE_LOCK_POLL_MS = 20
export const ARCHIVE_LOCK_HEARTBEAT_MS = 10 * 1000
const ARCHIVE_LOCK_UNLINK_ATTEMPTS = 5
/** Short burst for Windows delete-lag `EPERM` when the sidecar is already gone. */
const ARCHIVE_LOCK_BUSY_RETRIES = 25

const archiveLocksHeld = new Map()

export function archiveLockPath(targetPath) {
  return `${targetPath}.lock`
}

function sleepSync(ms) {
  if (!(ms > 0)) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) {
      // spin: Atomics.wait unavailable
    }
  }
}

function isLockHandoffError(err) {
  return Boolean(err && err.code === 'EEXIST')
}

function isExclusiveCreateBusyError(err) {
  return Boolean(
    err &&
      (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY' || err.code === 'EAGAIN')
  )
}

function lockSidecarExists(lockPath) {
  try {
    return fs.existsSync(lockPath)
  } catch {
    return false
  }
}

function readArchiveLockToken(lockPath) {
  try {
    return fs.readFileSync(lockPath, 'utf8')
  } catch {
    return null
  }
}

function lockTokenPid(token) {
  const pid = Number(String(token || '').split(':')[0])
  return Number.isInteger(pid) ? pid : null
}

function tryCreateArchiveLock(lockPath) {
  const fd = fs.openSync(lockPath, 'wx')
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}\n`
  try {
    fs.writeFileSync(fd, token)
  } catch (err) {
    try {
      fs.closeSync(fd)
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockPath)
    } catch {
      // ignore
    }
    throw err
  }
  return { fd, token }
}

function touchArchiveLock(fd, lockPath) {
  const now = new Date()
  try {
    if (fd != null && typeof fs.futimesSync === 'function') {
      fs.futimesSync(fd, now, now)
      return
    }
  } catch {
    // fall through to path utimes
  }
  try {
    fs.utimesSync(lockPath, now, now)
  } catch {
    // holder still owns the fd
  }
}

/**
 * Move a stale sidecar aside instead of unlinking in place. Rename is atomic:
 * only one waiter can steal a given token, so a newly created live lock cannot
 * be deleted by a second waiter that already observed the old token.
 */
function stealStaleArchiveLock(lockPath, staleMs) {
  const seen = readArchiveLockToken(lockPath)
  if (seen == null) return false
  let mtimeMs = 0
  try {
    mtimeMs = Number(fs.statSync(lockPath).mtimeMs || 0)
  } catch {
    return false
  }
  if (!(Date.now() - mtimeMs > staleMs)) return false
  const again = readArchiveLockToken(lockPath)
  if (again == null || again !== seen) return false
  const stolen = `${lockPath}.stolen.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`
  try {
    fs.renameSync(lockPath, stolen)
  } catch {
    return false
  }
  try {
    fs.unlinkSync(stolen)
  } catch {
    // leftover trash is not the live lock path
  }
  return true
}

function recoverOwnLeftoverLock(lockPath, key) {
  if (archiveLocksHeld.has(key)) return false
  const token = readArchiveLockToken(lockPath)
  if (lockTokenPid(token) !== process.pid) return false
  try {
    fs.unlinkSync(lockPath)
    return true
  } catch {
    try {
      const stolen = `${lockPath}.leftover.${process.pid}.${Date.now()}`
      fs.renameSync(lockPath, stolen)
      try {
        fs.unlinkSync(stolen)
      } catch {
        // ignore trash
      }
      return true
    } catch {
      return false
    }
  }
}

function releaseArchiveLock(lockPath, token, fd, pollMs) {
  try {
    if (fd != null) fs.closeSync(fd)
  } catch {
    // already closed
  }
  for (let i = 0; i < ARCHIVE_LOCK_UNLINK_ATTEMPTS; i++) {
    const current = readArchiveLockToken(lockPath)
    if (current !== token) return
    try {
      fs.unlinkSync(lockPath)
      return
    } catch (err) {
      if (err?.code === 'ENOENT') return
      if (i === ARCHIVE_LOCK_UNLINK_ATTEMPTS - 1) return
      sleepSync(pollMs)
    }
  }
}

/**
 * Cross-process exclusive lock around an archive path. Re-entrant in the same
 * process so a folder-level NFL write can nest per-file JSONL appends.
 * Existence of `path.lock` via `wx` is the mutex (no flock / no extra deps).
 * The creating fd stays open and is heartbeated so a live holder is not
 * treated as crashed. Stale recovery renames the sidecar; release unlinks
 * only while the token still matches.
 */
export function withArchiveFileLock(targetPath, fn, options = {}) {
  if (!targetPath) throw new ArchiveWriteError('withArchiveFileLock requires a path')
  const lockPath = archiveLockPath(targetPath)
  const key = path.resolve(lockPath)
  const held = archiveLocksHeld.get(key)
  if (held) {
    archiveLocksHeld.set(key, { ...held, depth: held.depth + 1 })
    try {
      return fn()
    } finally {
      const current = archiveLocksHeld.get(key)
      if (current && current.depth > 1) {
        archiveLocksHeld.set(key, { ...current, depth: current.depth - 1 })
      }
    }
  }

  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const waitMs = options.waitMs ?? ARCHIVE_LOCK_WAIT_MS
  const staleMs = options.staleMs ?? ARCHIVE_LOCK_STALE_MS
  const pollMs = options.pollMs ?? ARCHIVE_LOCK_POLL_MS
  const heartbeatMs = options.heartbeatMs ?? ARCHIVE_LOCK_HEARTBEAT_MS
  const deadline = Date.now() + Math.max(0, waitMs)
  let acquired = null
  let busyTries = 0

  while (acquired == null) {
    try {
      acquired = tryCreateArchiveLock(lockPath)
    } catch (err) {
      if (isLockHandoffError(err)) {
        busyTries = 0
        recoverOwnLeftoverLock(lockPath, key)
        stealStaleArchiveLock(lockPath, staleMs)
      } else if (isExclusiveCreateBusyError(err)) {
        busyTries += 1
        // Windows can return EPERM while the previous holder is deleting.
        // A missing sidecar plus a persistent EACCES is a real permission
        // failure — do not wait out the full lock timeout.
        if (!lockSidecarExists(lockPath) && busyTries > ARCHIVE_LOCK_BUSY_RETRIES) throw err
      } else {
        throw err
      }
      if (Date.now() >= deadline) {
        if (isExclusiveCreateBusyError(err) && !lockSidecarExists(lockPath)) throw err
        throw new ArchiveWriteError(
          `archive lock timed out for ${targetPath}. Another writer still holds ${lockPath}.`,
          { filePath: targetPath, lockPath, code: 'ARCHIVE_LOCK_TIMEOUT', cause: err }
        )
      }
      sleepSync(pollMs)
    }
  }

  const { fd, token } = acquired
  touchArchiveLock(fd, lockPath)
  archiveLocksHeld.set(key, { token, fd, depth: 1 })
  let timer = null
  if (heartbeatMs > 0) {
    timer = setInterval(() => touchArchiveLock(fd, lockPath), heartbeatMs)
    if (typeof timer.unref === 'function') timer.unref()
  }
  try {
    return fn()
  } finally {
    if (timer) clearInterval(timer)
    archiveLocksHeld.delete(key)
    releaseArchiveLock(lockPath, token, fd, pollMs)
  }
}

/**
 * UTC calendar day YYYY-MM-DD. Accepts Date or parseable string.
 * Invalid / missing values fall back to now.
 */
export function toUtcDayStamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10)
  return d.toISOString().slice(0, 10)
}

export function dailyJsonlFilename(filenamePrefix, date = new Date()) {
  return `${filenamePrefix}-${toUtcDayStamp(date)}.jsonl`
}

/**
 * First usable timestamp among `fields` on `row`, else now.
 * Used to split export dumps by archived_at / fetched_at / game_time.
 */
export function rowArchiveDate(row, fields = []) {
  if (row && fields.length) {
    for (const field of fields) {
      if (row[field]) {
        const d = new Date(row[field])
        if (!Number.isNaN(d.getTime())) return d
      }
    }
  }
  return new Date()
}

export function resolvePropLinesDir(repoRoot = process.cwd()) {
  return process.env.ARCHIVE_PROP_LINES_DIR || path.join(repoRoot, DEFAULT_PROP_LINES_REL)
}

export function resolveBoxScoresDir(repoRoot = process.cwd()) {
  return process.env.ARCHIVE_BOX_SCORES_DIR || path.join(repoRoot, DEFAULT_BOX_SCORES_REL)
}

export function resolveNflBoxScoresDir(repoRoot = process.cwd()) {
  return process.env.ARCHIVE_NFL_BOX_SCORES_DIR || path.join(repoRoot, DEFAULT_NFL_BOX_SCORES_REL)
}

/**
 * Archive only a true final with a real score. Postponed / cancelled /
 * if-necessary 0-0 placeholders must not write a box-score JSONL.
 */
export function shouldArchiveBoxScore(game) {
  return canGradeFromGame(game)
}

export function boxScoreArchiveMetadata(game, { source = 'mlb-statsapi', now = new Date() } = {}) {
  const instant = now instanceof Date ? now : new Date(now)
  return {
    source,
    archivedAt: instant.toISOString(),
    gamePk: game?.mlbGameId || game?.gamePk || null,
  }
}

export function boxScoreArchiveRows(game, allStats, options = {}) {
  if (!shouldArchiveBoxScore(game) || !allStats || typeof allStats !== 'object') return []
  const meta = boxScoreArchiveMetadata(game, options)
  return Object.entries(allStats).map(([name, stats]) => ({
    game_id: game.id,
    sport: game.sport || 'mlb',
    player_name: name,
    team: null,
    stats,
    ...meta,
  }))
}

export function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeysDeep(value[key])])
    )
  }
  return value
}

export function stableHash(value) {
  const json = JSON.stringify(sortKeysDeep(value))
  return crypto.createHash('sha256').update(json).digest('hex')
}

export function parseJsonlLines(text) {
  const records = []
  const corrupt = []
  if (!text) return { records, corrupt }
  const lines = String(text).split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    try {
      records.push(JSON.parse(line))
    } catch {
      corrupt.push({ lineNumber: i + 1, line })
    }
  }
  return { records, corrupt }
}

/**
 * Inspect JSONL text for append-safety. A file is append-safe only when it is
 * empty or ends on a newline record boundary AND every non-empty line parses.
 * Does not modify bytes.
 */
export function inspectJsonlText(text) {
  const issues = []
  if (text == null || text === '') {
    return { records: [], corrupt: [], issues, endsAtRecordBoundary: true, appendable: true }
  }
  const source = String(text)
  const endsAtRecordBoundary = source.endsWith('\n')
  if (!endsAtRecordBoundary) {
    issues.push({
      kind: 'truncated_tail',
      detail: 'file does not end with a newline record boundary',
    })
  }
  const parsed = parseJsonlLines(source)
  for (const item of parsed.corrupt) {
    issues.push({ kind: 'corrupt_line', ...item })
  }
  return {
    records: parsed.records,
    corrupt: parsed.corrupt,
    issues,
    endsAtRecordBoundary,
    appendable: issues.length === 0,
  }
}

export function jsonlRecoveryGuidance(filePath) {
  return [
    `Archive append aborted for ${filePath}. Damaged bytes were left untouched.`,
    'Do not delete cache or archive files.',
    'Recovery: copy the file aside, keep every complete JSONL line, leave the incomplete tail in the damaged copy, validate remaining objects, then retry the append.',
    'Cleanup deletion must stay aborted until a verified append succeeds.',
  ].join(' ')
}

export function assertJsonlAppendable(text, filePath) {
  const inspect = inspectJsonlText(text)
  if (!inspect.appendable) {
    throw new ArchiveWriteError(
      `archive append aborted: existing JSONL is not append-safe (${filePath}). ${jsonlRecoveryGuidance(filePath)}`,
      {
        filePath,
        issues: inspect.issues,
        code: 'JSONL_NOT_APPENDABLE',
      }
    )
  }
  return inspect
}

function encodeJsonlPayload(rows) {
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n'
}

/**
 * Index of `rows` as a contiguous sequence in `records` starting at `from`.
 * -1 if that exact sequence is not present (another writer's lines may sit
 * before or after ours).
 */
export function indexOfJsonlRows(records, rows, from = 0) {
  if (!rows.length) return from
  const haystack = records || []
  if (haystack.length - from < rows.length) return -1
  const wanted = rows.map((row) => stableHash(row))
  for (let i = from; i <= haystack.length - rows.length; i++) {
    let match = true
    for (let j = 0; j < rows.length; j++) {
      if (stableHash(haystack[i + j]) !== wanted[j]) {
        match = false
        break
      }
    }
    if (match) return i
  }
  return -1
}

/**
 * Post-append check: prior bytes must stay a prefix, our rows must appear as
 * complete JSONL, and extra complete JSONL lines from another writer are not
 * treated as a partial write. Truncated tails still fail closed.
 */
export function verifyJsonlAppendResult({ before, rows, actual, filePath }) {
  const prior = inspectJsonlText(before)
  const payload = encodeJsonlPayload(rows)

  if (actual == null) {
    throw new ArchiveWriteError(`archive verify failed: missing ${filePath} after append`, {
      filePath,
      code: 'JSONL_MISSING_AFTER_WRITE',
    })
  }

  if (!String(actual).startsWith(before)) {
    throw new ArchiveWriteError(
      `archive verify failed: on-disk contents mismatch after append (${filePath}). Partial write preserved; do not truncate. ${jsonlRecoveryGuidance(filePath)}`,
      { filePath, code: 'JSONL_PARTIAL_WRITE' }
    )
  }

  const suffix = String(actual).slice(before.length)
  const onDisk = inspectJsonlText(actual)

  if (suffix === payload || suffix.startsWith(payload)) {
    const extra = suffix.slice(payload.length)
    if (extra) {
      const extraInspect = inspectJsonlText(extra)
      if (!extraInspect.appendable) {
        throw new ArchiveWriteError(
          `archive verify failed: on-disk JSONL unreadable after append (${filePath}). ${jsonlRecoveryGuidance(filePath)}`,
          { filePath, issues: extraInspect.issues, code: 'JSONL_ON_DISK_UNREADABLE' }
        )
      }
    } else if (!onDisk.appendable) {
      throw new ArchiveWriteError(
        `archive verify failed: on-disk JSONL unreadable after append (${filePath}). ${jsonlRecoveryGuidance(filePath)}`,
        { filePath, issues: onDisk.issues, code: 'JSONL_ON_DISK_UNREADABLE' }
      )
    }
    const start = prior.records.length
    const appended = onDisk.records.slice(start, start + rows.length)
    for (let i = 0; i < rows.length; i++) {
      if (stableHash(appended[i]) !== stableHash(rows[i])) {
        throw new ArchiveWriteError(
          `archive verify failed: on-disk appended row hash mismatch in ${filePath}`,
          { filePath, index: i, code: 'JSONL_ROW_HASH_MISMATCH' }
        )
      }
    }
    return { written: rows.length, file: filePath, records: appended }
  }

  if (payload.startsWith(suffix) && suffix.length < payload.length) {
    throw new ArchiveWriteError(
      `archive verify failed: on-disk contents mismatch after append (${filePath}). Partial write preserved; do not truncate. ${jsonlRecoveryGuidance(filePath)}`,
      { filePath, code: 'JSONL_PARTIAL_WRITE' }
    )
  }

  if (!onDisk.appendable) {
    throw new ArchiveWriteError(
      `archive verify failed: on-disk JSONL unreadable after append (${filePath}). ${jsonlRecoveryGuidance(filePath)}`,
      { filePath, issues: onDisk.issues, code: 'JSONL_ON_DISK_UNREADABLE' }
    )
  }

  if (onDisk.records.length < prior.records.length) {
    throw new ArchiveWriteError(
      `archive verify failed: on-disk JSONL length mismatch for ${filePath}`,
      {
        filePath,
        expected: prior.records.length + rows.length,
        actual: onDisk.records.length,
        code: 'JSONL_LENGTH_MISMATCH',
      }
    )
  }

  for (let i = 0; i < prior.records.length; i++) {
    if (stableHash(onDisk.records[i]) !== stableHash(prior.records[i])) {
      throw new ArchiveWriteError(
        `archive verify failed: on-disk contents mismatch after append (${filePath}). Partial write preserved; do not truncate. ${jsonlRecoveryGuidance(filePath)}`,
        { filePath, code: 'JSONL_PARTIAL_WRITE' }
      )
    }
  }

  const start = indexOfJsonlRows(onDisk.records, rows, prior.records.length)
  if (start < 0) {
    throw new ArchiveWriteError(
      `archive verify failed: on-disk appended row hash mismatch in ${filePath}`,
      { filePath, code: 'JSONL_ROW_HASH_MISMATCH' }
    )
  }

  return {
    written: rows.length,
    file: filePath,
    records: onDisk.records.slice(start, start + rows.length),
  }
}

export function readJsonlFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { records: [], corrupt: [], missing: true }
  }
  const text = fs.readFileSync(filePath, 'utf8')
  const parsed = parseJsonlLines(text)
  return { ...parsed, missing: false }
}

/**
 * Recursively collect records from every *.jsonl under `dir` (non-recursive
 * by default; set `recursive` to include nested folders).
 */
export function readJsonlDir(dir, { recursive = false } = {}) {
  const records = []
  const corrupt = []
  if (!dir || !fs.existsSync(dir)) {
    return { records, corrupt, missing: true }
  }

  const files = []
  const walk = (current) => {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name)
      const stat = fs.statSync(full)
      if (stat.isDirectory()) {
        if (recursive) walk(full)
        continue
      }
      if (name.endsWith('.jsonl')) files.push(full)
    }
  }
  walk(dir)
  files.sort()

  for (const file of files) {
    const parsed = readJsonlFile(file)
    records.push(...parsed.records)
    for (const item of parsed.corrupt) {
      corrupt.push({ file, ...item })
    }
  }
  return { records, corrupt, missing: false }
}

export function atomicWriteFile(filePath, contents) {
  if (!filePath) throw new ArchiveWriteError('atomicWriteFile requires a path')
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`
  fs.writeFileSync(tmp, contents, 'utf8')
  try {
    const fd = fs.openSync(tmp, 'r+')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // fsync is best-effort; rename still happens
  }
  try {
    fs.renameSync(tmp, filePath)
  } catch (err) {
    if (err && (err.code === 'EEXIST' || err.code === 'EPERM' || err.code === 'EACCES')) {
      fs.rmSync(filePath, { force: true })
      fs.renameSync(tmp, filePath)
    } else {
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        // ignore cleanup
      }
      throw err
    }
  }
}

export function verifyFileContents(filePath, expected) {
  if (!fs.existsSync(filePath)) {
    throw new ArchiveWriteError(`archive verify failed: missing ${filePath}`, { filePath })
  }
  const actual = fs.readFileSync(filePath, 'utf8')
  if (actual !== expected) {
    throw new ArchiveWriteError(`archive verify failed: contents mismatch for ${filePath}`, {
      filePath,
    })
  }
  return true
}

export function writeJsonAtomic(filePath, value) {
  const contents = `${JSON.stringify(value, null, 2)}\n`
  atomicWriteFile(filePath, contents)
  verifyFileContents(filePath, contents)
  JSON.parse(fs.readFileSync(filePath, 'utf8'))
  return filePath
}

export function statJsonFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { missing: true, corrupt: false, value: null }
  }
  try {
    return { missing: false, corrupt: false, value: JSON.parse(fs.readFileSync(filePath, 'utf8')) }
  } catch {
    return { missing: false, corrupt: true, value: null }
  }
}

export function readJsonFile(filePath) {
  const stat = statJsonFile(filePath)
  return stat.value
}

/**
 * Replace a JSONL file with `records` (atomic + verified). Does not delete
 * sibling archive files. Corrupt historical lines are the caller's problem:
 * pass them through if they must stay on disk.
 */
export function writeJsonlAtomic(filePath, records) {
  const contents =
    records.length === 0 ? '' : `${records.map((row) => JSON.stringify(row)).join('\n')}\n`
  atomicWriteFile(filePath, contents)
  verifyFileContents(filePath, contents)
  const parsed = readJsonlFile(filePath)
  if (parsed.corrupt.length > 0) {
    throw new ArchiveWriteError(`archive verify failed: corrupt JSONL in ${filePath}`, {
      filePath,
      corrupt: parsed.corrupt.length,
    })
  }
  if (parsed.records.length !== records.length) {
    throw new ArchiveWriteError(`archive verify failed: JSONL length mismatch for ${filePath}`, {
      filePath,
      expected: records.length,
      actual: parsed.records.length,
    })
  }
  return parsed.records
}

/**
 * Append one JSON object per line to `{dir}/{prefix}-YYYY-MM-DD.jsonl`.
 * Creates `dir` recursively. No-op on empty/missing rows. Returns count written.
 *
 * Unverified append — kept for MLB export compatibility. Prefer
 * `appendJsonlVerified` when a later delete depends on the write.
 */
export function appendJsonl(dir, filenamePrefix, rows, date = new Date()) {
  if (!rows || rows.length === 0) return 0
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, dailyJsonlFilename(filenamePrefix, date))
  const payload = encodeJsonlPayload(rows)
  withArchiveFileLock(file, () => {
    fs.appendFileSync(file, payload, 'utf8')
  })
  return rows.length
}

/**
 * Append rows to an existing JSONL path. Takes a cross-process lock, then
 * validates the existing file's record boundary and parseability BEFORE
 * writing. After write, proves prior records are intact and our rows are
 * present as complete JSONL. Extra complete lines from another writer are
 * not treated as a partial write. On failure, damaged bytes are left in
 * place — never truncated or rewritten. Callers that delete a DB source
 * must abort.
 */
export function appendJsonlToFile(filePath, rows, options = {}) {
  if (!filePath) throw new ArchiveWriteError('appendJsonlToFile requires a path')
  if (!rows || rows.length === 0) return { written: 0, file: filePath, records: [] }

  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  return withArchiveFileLock(
    filePath,
    () => {
      const existed = fs.existsSync(filePath)
      const before = existed ? fs.readFileSync(filePath, 'utf8') : ''
      assertJsonlAppendable(before, filePath)
      const payload = encodeJsonlPayload(rows)

      try {
        fs.appendFileSync(filePath, payload, 'utf8')
      } catch (err) {
        throw new ArchiveWriteError(
          `archive append failed to write ${filePath}. ${jsonlRecoveryGuidance(filePath)}`,
          { filePath, code: 'JSONL_WRITE_FAILED', cause: err }
        )
      }

      if (!fs.existsSync(filePath)) {
        throw new ArchiveWriteError(`archive verify failed: missing ${filePath} after append`, {
          filePath,
          code: 'JSONL_MISSING_AFTER_WRITE',
        })
      }

      const actual = fs.readFileSync(filePath, 'utf8')
      return verifyJsonlAppendResult({ before, rows, actual, filePath })
    },
    options
  )
}

/**
 * Append rows, then prove the on-disk file is readable including prior
 * records. Throws ArchiveWriteError on mismatch so callers can abort deletes.
 * Existing bytes are never rewritten.
 */
export function appendJsonlVerified(dir, filenamePrefix, rows, date = new Date(), options = {}) {
  if (!rows || rows.length === 0) return { written: 0, file: null, records: [] }
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, dailyJsonlFilename(filenamePrefix, date))
  return appendJsonlToFile(file, rows, options)
}

/**
 * Append records to an existing JSONL file (or create it). Same append-safety
 * and on-disk verification as appendJsonlVerified (used by the NFL index).
 */
export function appendJsonlRecords(filePath, rows, options = {}) {
  if (!rows || rows.length === 0) return { written: 0, file: filePath, records: [] }
  return appendJsonlToFile(filePath, rows, options)
}

/**
 * Scan every *.jsonl in `dir` (top-level only) and collect unique values of `field`.
 * Used by the MLB validator to skip GameBoxScore games that are already on disk.
 */
export function loadJsonlFieldSet(dir, field) {
  const values = new Set()
  if (!dir || !fs.existsSync(dir)) return values
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'))
  for (const name of files) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line)
        if (obj[field] != null) values.add(obj[field])
      } catch {
        // skip malformed lines
      }
    }
  }
  return values
}

export function rowsForResearchArchiveExport(table, rows) {
  if (String(table || '') === 'ClosingOdds') {
    return filterClosingOddsForResearchArchive(rows)
  }
  return Array.isArray(rows) ? rows : []
}

/**
 * Group rows into UTC-day buckets using the first present field.
 */
export function groupRowsByUtcDay(rows, fields) {
  const groups = new Map()
  for (const row of rows) {
    const day = toUtcDayStamp(rowArchiveDate(row, fields))
    if (!groups.has(day)) groups.set(day, [])
    groups.get(day).push(row)
  }
  return groups
}
