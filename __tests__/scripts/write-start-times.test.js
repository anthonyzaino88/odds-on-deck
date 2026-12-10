import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  addCalendarDay,
  atomicWriteJson,
  buildStartTimesPayload,
  etDayUtcWindow,
  etTodayKey,
  formatStartEt,
  gameToStartRow,
  parseStartTimesArgs,
  runSelfTest,
} from '../../scripts/ops/write-start-times.js'

const script = path.join(process.cwd(), 'scripts', 'ops', 'write-start-times.js')

function runCli(args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })
}

describe('write-start-times', () => {
  test('CLI requires --out and documents --self-test', () => {
    expect(parseStartTimesArgs(['--self-test'])).toMatchObject({ selfTest: true, out: null })
    expect(parseStartTimesArgs(['--out', 'inbox/start-times.json', '--date', '2026-01-15'])).toMatchObject({
      out: 'inbox/start-times.json',
      date: '2026-01-15',
    })
    const src = fs.readFileSync(script, 'utf8')
    expect(src).toContain('node scripts/ops/write-start-times.js --out <path> [--date YYYY-MM-DD]')
    expect(src).toContain('node scripts/ops/write-start-times.js --self-test')
    expect(src).toMatch(/createScriptSupabaseClient/)
    expect(src).toMatch(/\.select\('sport, date, status'\)/)
    expect(src).not.toMatch(/\.insert\(|\.update\(|\.upsert\(|\.delete\(/)
    expect(src).not.toMatch(/CLV_APPLY|SNAPSHOT_APPLY/)
    expect(src).not.toMatch(/ODDS_CLOSE_CAPTURE_DAILY_CAP|ODDS_GAME_LINE_RESERVED_SLOTS|ODDS_GAME_LINE_CLOSE_DAILY_CAP/)
  })

  test('--self-test checks EST and EDT windows and offsets', () => {
    expect(runSelfTest()).toEqual({ ok: true })
    const est = etDayUtcWindow('2026-01-15')
    expect(est.startIso).toBe('2026-01-15T05:00:00.000Z')
    expect(est.endIso).toBe('2026-01-16T05:00:00.000Z')
    expect(formatStartEt(new Date('2026-01-16T00:00:00.000Z'))).toBe('2026-01-15T19:00:00-05:00')
    const edt = etDayUtcWindow('2026-07-15')
    expect(edt.startIso).toBe('2026-07-15T04:00:00.000Z')
    expect(edt.endIso).toBe('2026-07-16T04:00:00.000Z')
    expect(formatStartEt(new Date('2026-07-15T23:00:00.000Z'))).toBe('2026-07-15T19:00:00-04:00')
    expect(addCalendarDay('2026-01-31')).toBe('2026-02-01')
    expect(etTodayKey(new Date('2026-01-16T04:30:00.000Z'))).toBe('2026-01-15')
  })

  test('excludes postponed/cancelled and sorts by start', () => {
    const payload = buildStartTimesPayload([
      { sport: 'nhl', date: '2026-01-16T01:00:00', status: 'scheduled' },
      { sport: 'nfl', date: '2026-01-16T00:00:00', status: 'scheduled' },
      { sport: 'mlb', date: '2026-01-16T02:00:00', status: 'postponed' },
      { sport: 'nhl', date: '2026-01-16T03:00:00', status: 'cancelled' },
    ], { dayKey: '2026-01-15', now: new Date('2026-01-15T12:00:00.000Z') })
    expect(payload).toMatchObject({
      dayKey: '2026-01-15',
      timeZone: 'America/New_York',
    })
    expect(payload.games).toEqual([
      { sport: 'nfl', startET: '2026-01-15T19:00:00-05:00' },
      { sport: 'nhl', startET: '2026-01-15T20:00:00-05:00' },
    ])
    expect(gameToStartRow({ sport: 'nba', date: '2026-01-16T00:00:00', status: 'scheduled' })).toBeNull()
  })

  test('writes JSON atomically and the CLI self-test exits 0', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-times-'))
    const out = path.join(dir, 'inbox', 'start-times.json')
    atomicWriteJson(out, {
      dayKey: '2026-01-15',
      timeZone: 'America/New_York',
      writtenAt: '2026-01-15T12:00:00.000Z',
      games: [{ sport: 'nhl', startET: '2026-01-15T19:00:00-05:00' }],
    })
    const parsed = JSON.parse(fs.readFileSync(out, 'utf8'))
    expect(parsed.games[0].startET).toBe('2026-01-15T19:00:00-05:00')
    fs.rmSync(dir, { recursive: true, force: true })

    const self = runCli(['--self-test'])
    expect(self.status).toBe(0)
    expect(self.stdout).toMatch(/START_TIMES_STATUS=ok games=0 out=self-test/)
    const missing = runCli([])
    expect(missing.status).toBe(1)
    expect(missing.stdout).toMatch(/START_TIMES_STATUS=error reason=missing-out/)
  })
})
