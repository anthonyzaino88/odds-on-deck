import { fork } from 'node:child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  ArchiveWriteError,
  appendJsonl,
  appendJsonlRecords,
  appendJsonlToFile,
  appendJsonlVerified,
  archiveLockPath,
  dailyJsonlFilename,
  filterClosingOddsForResearchArchive,
  groupRowsByUtcDay,
  rowsForResearchArchiveExport,
  inspectJsonlText,
  loadJsonlFieldSet,
  resolveBoxScoresDir,
  resolveNflBoxScoresDir,
  resolvePropLinesDir,
  shouldArchiveBoxScore,
  boxScoreArchiveRows,
  toUtcDayStamp,
  verifyJsonlAppendResult,
  withArchiveFileLock,
} from '../../lib/local-archive.js'

const ARCHIVE_RACE_CHILD = path.join(process.cwd(), '__tests__', 'helpers', 'archive-race-child.mjs')

function runArchiveChild(config, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = fork(ARCHIVE_RACE_CHILD, [JSON.stringify(config)], {
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`archive child timed out\n${err}\n${out}`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.stderr.on('data', (chunk) => {
      err += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', () => {
      clearTimeout(timer)
      const line = out.trim().split('\n').filter(Boolean).pop()
      if (!line) {
        reject(new Error(`archive child produced no result\n${err}\n${out}`))
        return
      }
      resolve(JSON.parse(line))
    })
  })
}

async function waitForFiles(paths, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (paths.some((p) => !fs.existsSync(p))) {
    if (Date.now() > deadline) throw new Error(`missing ready files: ${paths.join(', ')}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ood-archive-'))
}

describe('toUtcDayStamp / dailyJsonlFilename', () => {
  test('formats UTC calendar day', () => {
    expect(toUtcDayStamp(new Date('2026-04-12T23:15:00.000Z'))).toBe('2026-04-12')
    expect(dailyJsonlFilename('prop-lines', '2026-04-12T01:00:00.000Z')).toBe(
      'prop-lines-2026-04-12.jsonl'
    )
  })

  test('falls back to today for invalid dates', () => {
    expect(toUtcDayStamp('not-a-date')).toBe(new Date().toISOString().slice(0, 10))
  })
})

describe('resolvePropLinesDir / resolveBoxScoresDir / resolveNflBoxScoresDir', () => {
  const prevProp = process.env.ARCHIVE_PROP_LINES_DIR
  const prevBox = process.env.ARCHIVE_BOX_SCORES_DIR
  const prevNfl = process.env.ARCHIVE_NFL_BOX_SCORES_DIR

  afterEach(() => {
    if (prevProp === undefined) delete process.env.ARCHIVE_PROP_LINES_DIR
    else process.env.ARCHIVE_PROP_LINES_DIR = prevProp
    if (prevBox === undefined) delete process.env.ARCHIVE_BOX_SCORES_DIR
    else process.env.ARCHIVE_BOX_SCORES_DIR = prevBox
    if (prevNfl === undefined) delete process.env.ARCHIVE_NFL_BOX_SCORES_DIR
    else process.env.ARCHIVE_NFL_BOX_SCORES_DIR = prevNfl
  })

  test('defaults are repo-relative under research/archive', () => {
    delete process.env.ARCHIVE_PROP_LINES_DIR
    delete process.env.ARCHIVE_BOX_SCORES_DIR
    delete process.env.ARCHIVE_NFL_BOX_SCORES_DIR
    const root = '/tmp/ood-checkout'
    expect(resolvePropLinesDir(root)).toBe(path.join(root, 'research', 'archive', 'prop-lines'))
    expect(resolveBoxScoresDir(root)).toBe(path.join(root, 'research', 'archive', 'box-scores'))
    expect(resolveNflBoxScoresDir(root)).toBe(
      path.join(root, 'research', 'archive', 'box-scores', 'nfl')
    )
  })

  test('env overrides win when set', () => {
    process.env.ARCHIVE_PROP_LINES_DIR = 'C:\\Users\\zaino\\Desktop\\Odds on Deck\\research\\archive\\prop-lines'
    process.env.ARCHIVE_BOX_SCORES_DIR = 'C:\\Users\\zaino\\Desktop\\Odds on Deck\\research\\archive\\box-scores'
    process.env.ARCHIVE_NFL_BOX_SCORES_DIR = 'C:\\Users\\zaino\\Desktop\\Odds on Deck\\research\\archive\\box-scores\\nfl'
    expect(resolvePropLinesDir('/ignored')).toBe(process.env.ARCHIVE_PROP_LINES_DIR)
    expect(resolveBoxScoresDir('/ignored')).toBe(process.env.ARCHIVE_BOX_SCORES_DIR)
    expect(resolveNflBoxScoresDir('/ignored')).toBe(process.env.ARCHIVE_NFL_BOX_SCORES_DIR)
  })
})

describe('appendJsonl', () => {
  let dir

  beforeEach(() => {
    dir = makeTempDir()
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('no-ops on empty or missing rows', () => {
    expect(appendJsonl(dir, 'prop-lines', [])).toBe(0)
    expect(appendJsonl(dir, 'prop-lines', null)).toBe(0)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  test('creates nested dirs and writes one JSON object per line (snake_case preserved)', () => {
    const nested = path.join(dir, 'research', 'archive', 'prop-lines')
    const rows = [
      { prop_id: 'p1', game_id: 'g1', player_name: 'Ada', threshold: 1.5 },
      { prop_id: 'p2', game_id: 'g1', player_name: 'Bea', threshold: 2.5 },
    ]
    const written = appendJsonl(nested, 'prop-lines', rows, new Date('2026-09-10T12:00:00.000Z'))
    expect(written).toBe(2)

    const file = path.join(nested, 'prop-lines-2026-09-10.jsonl')
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0])).toEqual(rows[0])
    expect(JSON.parse(lines[1])).toEqual(rows[1])
    expect(lines[0]).toContain('prop_id')
    expect(lines[0]).not.toContain('propId')
  })

  test('appends to an existing daily file', () => {
    appendJsonl(dir, 'box-scores', [{ game_id: 'g1', stats: { hits: 1 } }], '2026-09-10')
    appendJsonl(dir, 'box-scores', [{ game_id: 'g2', stats: { hits: 2 } }], '2026-09-10')

    const file = path.join(dir, 'box-scores-2026-09-10.jsonl')
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]).game_id).toBe('g1')
    expect(JSON.parse(lines[1]).stats).toEqual({ hits: 2 })
  })

  test('appendJsonlVerified rejects a truncated tail without modifying it', () => {
    const file = path.join(dir, 'box-scores-2026-09-10.jsonl')
    fs.writeFileSync(file, '{"interrupted":', 'utf8')
    expect(() => appendJsonlVerified(dir, 'box-scores', [{ game_id: 'g2' }], '2026-09-10')).toThrow(
      ArchiveWriteError
    )
    expect(fs.readFileSync(file, 'utf8')).toBe('{"interrupted":')
    expect(inspectJsonlText('{"interrupted":').appendable).toBe(false)
  })

  test('appendJsonlVerified rejects a corrupt existing file without rewriting it', () => {
    const file = path.join(dir, 'box-scores-2026-09-10.jsonl')
    const damaged = '{"ok":true}\nnot-json\n'
    fs.writeFileSync(file, damaged, 'utf8')
    expect(() => appendJsonlVerified(dir, 'box-scores', [{ game_id: 'g2' }], '2026-09-10')).toThrow(
      ArchiveWriteError
    )
    expect(fs.readFileSync(file, 'utf8')).toBe(damaged)
  })

  test('appendJsonlRecords has the same truncated-tail protection', () => {
    const file = path.join(dir, 'index.jsonl')
    fs.writeFileSync(file, '{"interrupted":', 'utf8')
    expect(() => appendJsonlRecords(file, [{ provider_event_id: 'x' }])).toThrow(ArchiveWriteError)
    expect(fs.readFileSync(file, 'utf8')).toBe('{"interrupted":')
  })

  test('partial write is detected from on-disk bytes and not truncated back', () => {
    const first = appendJsonlVerified(dir, 'box-scores', [{ game_id: 'g1' }], '2026-09-10')
    const before = fs.readFileSync(first.file, 'utf8')
    const realAppend = fs.appendFileSync.bind(fs)
    const spy = jest.spyOn(fs, 'appendFileSync').mockImplementation((p, data, enc) => {
      realAppend(p, String(data).slice(0, 8), enc)
    })
    try {
      expect(() => appendJsonlVerified(dir, 'box-scores', [{ game_id: 'g2' }], '2026-09-10')).toThrow(
        ArchiveWriteError
      )
    } finally {
      spy.mockRestore()
    }
    const after = fs.readFileSync(first.file, 'utf8')
    expect(after.startsWith(before)).toBe(true)
    expect(after.length).toBeGreaterThan(before.length)
    expect(JSON.parse(after.split('\n')[0])).toEqual({ game_id: 'g1' })
  })

  test('valid appends preserve existing records', () => {
    const first = appendJsonlVerified(dir, 'box-scores', [{ game_id: 'g1' }], '2026-09-10')
    const second = appendJsonlVerified(dir, 'box-scores', [{ game_id: 'g2' }], '2026-09-10')
    expect(second.written).toBe(1)
    const lines = fs.readFileSync(first.file, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0])).toEqual({ game_id: 'g1' })
    expect(JSON.parse(lines[1])).toEqual({ game_id: 'g2' })
    expect(fs.existsSync(archiveLockPath(first.file))).toBe(false)
  })

  test('post-append verify accepts another writer\'s complete JSONL after our payload', () => {
    const before = `${JSON.stringify({ game_id: 'g1' })}\n`
    const rows = [{ game_id: 'g2' }]
    const extra = `${JSON.stringify({ game_id: 'g3', fetched_at: '2026-12-17T13:16:55.442Z' })}\n`
    const actual = before + `${JSON.stringify(rows[0])}\n` + extra
    const result = verifyJsonlAppendResult({
      before,
      rows,
      actual,
      filePath: path.join(dir, 'index.jsonl'),
    })
    expect(result.written).toBe(1)
    expect(result.records).toEqual(rows)
  })

  test('post-append verify accepts another writer\'s complete JSONL before our payload', () => {
    const before = `${JSON.stringify({ game_id: 'g1' })}\n`
    const rows = [{ game_id: 'g2', fetched_at: '2026-12-17T13:16:55.442Z' }]
    const other = `${JSON.stringify({ game_id: 'g2', fetched_at: '2026-12-17T13:16:54.238Z' })}\n`
    const actual = before + other + `${JSON.stringify(rows[0])}\n`
    const result = verifyJsonlAppendResult({
      before,
      rows,
      actual,
      filePath: path.join(dir, 'index.jsonl'),
    })
    expect(result.written).toBe(1)
    expect(result.records).toEqual(rows)
    expect(inspectJsonlText(actual).records).toHaveLength(3)
  })

  test('post-append verify still flags a truncated payload as a partial write', () => {
    const before = `${JSON.stringify({ game_id: 'g1' })}\n`
    const rows = [{ game_id: 'g2-long-enough' }]
    const payload = `${JSON.stringify(rows[0])}\n`
    try {
      verifyJsonlAppendResult({
        before,
        rows,
        actual: before + payload.slice(0, 8),
        filePath: path.join(dir, 'index.jsonl'),
      })
      throw new Error('expected ArchiveWriteError')
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveWriteError)
      expect(err.code).toBe('JSONL_PARTIAL_WRITE')
      expect(err.message).toMatch(/Partial write preserved/)
    }
  })

  test('post-append verify flags a truncated extra tail after a complete append', () => {
    const before = `${JSON.stringify({ game_id: 'g1' })}\n`
    const rows = [{ game_id: 'g2' }]
    const actual = before + `${JSON.stringify(rows[0])}\n` + '{"interrupted":'
    try {
      verifyJsonlAppendResult({
        before,
        rows,
        actual,
        filePath: path.join(dir, 'index.jsonl'),
      })
      throw new Error('expected ArchiveWriteError')
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveWriteError)
      expect(err.code).toBe('JSONL_ON_DISK_UNREADABLE')
    }
  })

  test('post-append verify flags a damaged prefix as a partial write', () => {
    const before = `${JSON.stringify({ game_id: 'g1' })}\n`
    const rows = [{ game_id: 'g2' }]
    expect(() =>
      verifyJsonlAppendResult({
        before,
        rows,
        actual: `${JSON.stringify({ game_id: 'corrupted' })}\n${JSON.stringify(rows[0])}\n`,
        filePath: path.join(dir, 'index.jsonl'),
      })
    ).toThrow(/Partial write preserved/)
  })

  test('appendJsonlVerified does not treat a concurrent extra JSONL line as corruption', () => {
    const first = appendJsonlVerified(dir, 'box-scores', [{ game_id: 'g1' }], '2026-09-10')
    const realAppend = fs.appendFileSync.bind(fs)
    const spy = jest.spyOn(fs, 'appendFileSync').mockImplementation((p, data, enc) => {
      realAppend(p, JSON.stringify({ game_id: 'other', fetched_at: '2026-12-17T13:16:54.238Z' }) + '\n', enc)
      realAppend(p, data, enc)
    })
    try {
      const second = appendJsonlVerified(dir, 'box-scores', [{ game_id: 'g2' }], '2026-09-10')
      expect(second.written).toBe(1)
      expect(second.records).toEqual([{ game_id: 'g2' }])
    } finally {
      spy.mockRestore()
    }
    const parsed = inspectJsonlText(fs.readFileSync(first.file, 'utf8'))
    expect(parsed.appendable).toBe(true)
    expect(parsed.records.map((row) => row.game_id)).toEqual(['g1', 'other', 'g2'])
  })

  test('overlapping child processes append without a false partial-write error', async () => {
    const file = path.join(dir, 'index.jsonl')
    fs.writeFileSync(file, `${JSON.stringify({ game_id: 'prior' })}\n`, 'utf8')
    const goPath = path.join(dir, 'go')
    const readyA = path.join(dir, 'ready-a')
    const readyB = path.join(dir, 'ready-b')
    const started = [
      runArchiveChild({
        mode: 'append',
        filePath: file,
        rows: [{ game_id: 'a', fetched_at: '2026-12-17T13:16:54.238Z' }],
        readyPath: readyA,
        goPath,
      }),
      runArchiveChild({
        mode: 'append',
        filePath: file,
        rows: [{ game_id: 'b', fetched_at: '2026-12-17T13:16:55.442Z' }],
        readyPath: readyB,
        goPath,
      }),
    ]
    await waitForFiles([readyA, readyB])
    fs.writeFileSync(goPath, 'go')
    const results = await Promise.all(started)
    expect(results.map((r) => r.ok)).toEqual([true, true])
    expect(results.every((r) => r.code !== 'JSONL_PARTIAL_WRITE')).toBe(true)
    const parsed = inspectJsonlText(fs.readFileSync(file, 'utf8'))
    expect(parsed.appendable).toBe(true)
    expect(parsed.corrupt).toEqual([])
    expect(parsed.records).toHaveLength(3)
    expect(parsed.records[0]).toEqual({ game_id: 'prior' })
    expect(parsed.records.map((row) => row.game_id).sort()).toEqual(['a', 'b', 'prior'])
    expect(fs.existsSync(archiveLockPath(file))).toBe(false)
  })

  test('a live lock times out instead of interleaving the JSONL write', async () => {
    const file = path.join(dir, 'index.jsonl')
    fs.writeFileSync(file, `${JSON.stringify({ game_id: 'g1' })}\n`, 'utf8')
    const readyPath = path.join(dir, 'held')
    const holder = runArchiveChild({
      mode: 'hold-lock',
      filePath: file,
      readyPath,
      holdMs: 1500,
      waitMs: 5000,
      staleMs: 10_000,
    })
    await waitForFiles([readyPath])
    try {
      appendJsonlToFile(file, [{ game_id: 'g2' }], { waitMs: 80, pollMs: 10, staleMs: 10_000 })
      throw new Error('expected ArchiveWriteError')
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveWriteError)
      expect(err.code).toBe('ARCHIVE_LOCK_TIMEOUT')
      expect(err.message).toMatch(/archive lock timed out/)
    }
    expect(JSON.parse(fs.readFileSync(file, 'utf8').trim())).toEqual({ game_id: 'g1' })
    await holder
  })

  test('a stale sidecar lock is stolen so a later append can proceed', () => {
    const file = path.join(dir, 'index.jsonl')
    fs.writeFileSync(file, `${JSON.stringify({ game_id: 'g1' })}\n`, 'utf8')
    const lockPath = archiveLockPath(file)
    fs.writeFileSync(lockPath, 'dead:1\n', 'utf8')
    const stale = new Date(Date.now() - 1000)
    fs.utimesSync(lockPath, stale, stale)
    const result = appendJsonlToFile(file, [{ game_id: 'g2' }], { staleMs: 50, waitMs: 500, pollMs: 10 })
    expect(result.written).toBe(1)
    expect(fs.existsSync(lockPath)).toBe(false)
  })

  test('withArchiveFileLock is re-entrant in the same process', () => {
    const file = path.join(dir, 'index.jsonl')
    const seen = []
    withArchiveFileLock(file, () => {
      seen.push('outer')
      withArchiveFileLock(file, () => {
        seen.push('inner')
        appendJsonlToFile(file, [{ game_id: 'nested' }])
      })
    })
    expect(seen).toEqual(['outer', 'inner'])
    expect(JSON.parse(fs.readFileSync(file, 'utf8').trim())).toEqual({ game_id: 'nested' })
    expect(fs.existsSync(archiveLockPath(file))).toBe(false)
  })

  test('release leaves a successor lock in place', () => {
    const file = path.join(dir, 'index.jsonl')
    const lockPath = archiveLockPath(file)
    withArchiveFileLock(file, () => {
      fs.renameSync(lockPath, `${lockPath}.old`)
      fs.writeFileSync(lockPath, 'successor-token\n', 'utf8')
    })
    expect(fs.readFileSync(lockPath, 'utf8')).toBe('successor-token\n')
  })

  test('a missing lock token on release does not delete a successor file', () => {
    const file = path.join(dir, 'index.jsonl')
    const lockPath = archiveLockPath(file)
    withArchiveFileLock(file, () => {
      fs.rmSync(lockPath, { force: true })
      fs.writeFileSync(lockPath, 'successor-after-gap\n', 'utf8')
    })
    expect(fs.readFileSync(lockPath, 'utf8')).toBe('successor-after-gap\n')
  })

  test('this process recovers its own leftover sidecar instead of waiting', () => {
    const file = path.join(dir, 'index.jsonl')
    fs.writeFileSync(file, `${JSON.stringify({ game_id: 'g1' })}\n`, 'utf8')
    const lockPath = archiveLockPath(file)
    fs.writeFileSync(lockPath, `${process.pid}:leftover:test\n`, 'utf8')
    const result = appendJsonlToFile(file, [{ game_id: 'g2' }], { waitMs: 500, pollMs: 10, staleMs: 60_000 })
    expect(result.written).toBe(1)
    expect(fs.existsSync(lockPath)).toBe(false)
  })

  test('persistent EACCES without a sidecar is not reported as a lock timeout', () => {
    const file = path.join(dir, 'index.jsonl')
    const realOpen = fs.openSync.bind(fs)
    const spy = jest.spyOn(fs, 'openSync').mockImplementation((p, flag, ...rest) => {
      if (flag === 'wx') {
        const err = new Error('EACCES')
        err.code = 'EACCES'
        throw err
      }
      return realOpen(p, flag, ...rest)
    })
    const started = Date.now()
    try {
      try {
        withArchiveFileLock(file, () => 'held', { waitMs: 5000, pollMs: 10, staleMs: 60_000 })
        throw new Error('expected EACCES')
      } catch (err) {
        expect(err.code).toBe('EACCES')
        expect(err).not.toBeInstanceOf(ArchiveWriteError)
      }
    } finally {
      spy.mockRestore()
    }
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test('wx EPERM during lock handoff is retried', () => {
    const file = path.join(dir, 'index.jsonl')
    const realOpen = fs.openSync.bind(fs)
    let wxAttempts = 0
    const spy = jest.spyOn(fs, 'openSync').mockImplementation((p, flag, ...rest) => {
      if (flag === 'wx') {
        wxAttempts += 1
        if (wxAttempts === 1) {
          const err = new Error('EPERM')
          err.code = 'EPERM'
          throw err
        }
      }
      return realOpen(p, flag, ...rest)
    })
    try {
      withArchiveFileLock(file, () => 'held', { waitMs: 500, pollMs: 10, staleMs: 60_000 })
    } finally {
      spy.mockRestore()
    }
    expect(wxAttempts).toBeGreaterThanOrEqual(2)
    expect(fs.existsSync(archiveLockPath(file))).toBe(false)
  })

  test('stale recovery renames the sidecar instead of unlinking it in place', () => {
    const file = path.join(dir, 'index.jsonl')
    fs.writeFileSync(file, `${JSON.stringify({ game_id: 'g1' })}\n`, 'utf8')
    const lockPath = archiveLockPath(file)
    fs.writeFileSync(lockPath, 'dead:1\n', 'utf8')
    const stale = new Date(Date.now() - 1000)
    fs.utimesSync(lockPath, stale, stale)
    const renamedFrom = []
    const realRename = fs.renameSync.bind(fs)
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renamedFrom.push(String(from))
      return realRename(from, to)
    })
    try {
      const result = appendJsonlToFile(file, [{ game_id: 'g2' }], { staleMs: 50, waitMs: 500, pollMs: 10 })
      expect(result.written).toBe(1)
    } finally {
      renameSpy.mockRestore()
    }
    expect(renamedFrom).toContain(lockPath)
    expect(fs.existsSync(lockPath)).toBe(false)
  })
})

describe('loadJsonlFieldSet / groupRowsByUtcDay', () => {
  let dir

  beforeEach(() => {
    dir = makeTempDir()
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('collects game_id values across daily files and skips junk lines', () => {
    fs.writeFileSync(
      path.join(dir, 'box-scores-2026-09-09.jsonl'),
      JSON.stringify({ game_id: 'alpha', player_name: 'A' }) + '\nnot-json\n'
    )
    appendJsonl(dir, 'box-scores', [{ game_id: 'beta', player_name: 'B' }], '2026-09-10')

    const ids = loadJsonlFieldSet(dir, 'game_id')
    expect(ids.has('alpha')).toBe(true)
    expect(ids.has('beta')).toBe(true)
    expect(ids.size).toBe(2)
    expect(loadJsonlFieldSet(path.join(dir, 'missing'), 'game_id').size).toBe(0)
  })

  test('groups export rows by archived_at then game_time', () => {
    const groups = groupRowsByUtcDay(
      [
        { prop_id: 'a', archived_at: '2026-04-01T04:00:00.000Z' },
        { prop_id: 'b', game_time: '2026-04-02T18:00:00.000Z' },
        { prop_id: 'c', archived_at: '2026-04-01T20:00:00.000Z' },
      ],
      ['archived_at', 'game_time']
    )
    expect([...groups.keys()].sort()).toEqual(['2026-04-01', '2026-04-02'])
    expect(groups.get('2026-04-01').map((r) => r.prop_id)).toEqual(['a', 'c'])
    expect(groups.get('2026-04-02').map((r) => r.prop_id)).toEqual(['b'])
  })
})

describe('box-score archive gate', () => {
  const finalGame = {
    id: 'TOR_at_BAL_2026-09-23',
    sport: 'mlb',
    status: 'final',
    homeScore: 4,
    awayScore: 2,
    mlbGameId: '824785',
  }

  test('archives only a gradeable final and stamps source / archivedAt / gamePk', () => {
    expect(shouldArchiveBoxScore(finalGame)).toBe(true)
    expect(shouldArchiveBoxScore({ ...finalGame, status: 'scheduled', homeScore: 0, awayScore: 0 })).toBe(false)
    expect(shouldArchiveBoxScore({ ...finalGame, status: 'final', homeScore: 0, awayScore: 0 })).toBe(false)

    const rows = boxScoreArchiveRows(finalGame, { 'Vladimir Guerrero Jr.': { hits: 2 } }, {
      source: 'mlb-statsapi',
      now: new Date('2026-10-01T12:00:00.000Z'),
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      game_id: 'TOR_at_BAL_2026-09-23',
      player_name: 'Vladimir Guerrero Jr.',
      source: 'mlb-statsapi',
      archivedAt: '2026-10-01T12:00:00.000Z',
      gamePk: '824785',
    })
    expect(boxScoreArchiveRows({ ...finalGame, status: 'postponed' }, { 'A': { hits: 0 } })).toEqual([])
  })
})

describe('ClosingOdds research archive export', () => {
  test('drops book=attempted rows and leaves other tables unchanged', () => {
    const close = { id: 'clvclose:g1|fanduel|totals', book: 'FanDuel', total: 47.5 }
    const attempted = { id: 'clvclose:g1|attempted|totals', book: 'attempted', total: null }
    const morning = { id: 'snap-1', book: 'DraftKings', total: 46.5 }
    expect(filterClosingOddsForResearchArchive([attempted, close, morning])).toEqual([
      close,
      morning,
    ])
    expect(rowsForResearchArchiveExport('ClosingOdds', [attempted, close])).toEqual([close])
    const props = [{ prop_id: 'p1', book: 'attempted' }]
    expect(rowsForResearchArchiveExport('ArchivedPropLine', props)).toEqual(props)
    const src = fs.readFileSync(path.join(process.cwd(), 'lib/local-archive.js'), 'utf8')
    expect(src).toMatch(/export \{ filterClosingOddsForResearchArchive \} from '\.\/closing-line\.js'/)
    expect(src).toMatch(/Group rows into UTC-day buckets[\s\S]*export function groupRowsByUtcDay/)
    expect(src).not.toMatch(/function filterClosingOddsForResearchArchive/)
  })
})
