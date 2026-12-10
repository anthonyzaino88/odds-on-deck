import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const wrapper = path.join(process.cwd(), 'scripts', 'ops', 'scheduled-close-capture.ps1')
const stub = path.join(process.cwd(), '__tests__', 'scripts', 'stubs', 'close-capture-node-stub.js')

function findPwsh() {
  for (const name of ['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']) {
    const found = spawnSync(name, ['-NoProfile', '-Command', 'echo ok'], { encoding: 'utf8' })
    if (found.status === 0) return name
  }
  return null
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function runWrapper({
  adminRoot,
  now,
  extraArgs = [],
  usageText = null,
  startTimes = null,
  dryRun = true,
}) {
  const inbox = path.join(adminRoot, 'inbox')
  const logs = path.join(adminRoot, 'logs')
  fs.mkdirSync(inbox, { recursive: true })
  fs.mkdirSync(logs, { recursive: true })
  const startTimesPath = path.join(inbox, 'start-times.json')
  const statusPath = path.join(inbox, 'capture-status.json')
  const usagePath = path.join(inbox, 'capture-usage-2026-12-10.txt')
  if (startTimes) writeJson(startTimesPath, startTimes)
  if (usageText != null) fs.writeFileSync(usagePath, usageText)
  const args = [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', wrapper,
    '-AdminRoot', adminRoot,
    '-StartTimesPath', startTimesPath,
    '-StatusPath', statusPath,
    '-UsagePath', usagePath,
    '-RunLogDir', logs,
    '-NodeCommand', stub,
    '-NowOverride', now,
    '-BaseCap', '20',
  ]
  if (dryRun) args.push('-DryRun')
  args.push(...extraArgs)
  const shell = findPwsh()
  if (!shell) return { skipped: true }
  const result = spawnSync(shell, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, STUB_PLANNED_CALLS: '4', STUB_APPLY_CALLS: '2' },
  })
  return {
    skipped: false,
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    statusPath,
    usagePath,
    logs,
  }
}

const STARTS = {
  dayKey: '2026-12-10',
  timeZone: 'America/New_York',
  writtenAt: '2026-12-10T12:00:00.000Z',
  games: [],
}

describe('scheduled-close-capture.ps1 gate', () => {
  const shell = findPwsh()
  const maybe = shell ? test : test.skip

  test('wrapper documents the laptop CLI and start-times gate', () => {
    const src = fs.readFileSync(wrapper, 'utf8')
    expect(src).toContain('powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ops/scheduled-close-capture.ps1')
    expect(src).toContain('-DryRun')
    expect(src).toContain('-NflKickoffOverride')
    expect(src).toContain('-AdminRoot')
    expect(src).toContain('C:\\Users\\joann\\Desktop\\odds on deck admin')
    expect(src).not.toMatch(/CLV_APPLY|SNAPSHOT_APPLY/)
  })

  maybe('skips when no game starts within 40 minutes', () => {
    const adminRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'close-cap-'))
    const result = runWrapper({
      adminRoot,
      now: '2026-12-10T20:00:00-05:00',
      startTimes: {
        ...STARTS,
        games: [{ sport: 'nhl', startET: '2026-12-10T21:00:00-05:00' }],
      },
    })
    expect(result.stdout).toMatch(/SKIP_NO_GAME_SOON/)
    expect(result.status).toBe(0)
    const record = JSON.parse(fs.readFileSync(result.statusPath, 'utf8'))
    expect(record.mode).toBe('skip')
    expect(record.reason).toBe('SKIP_NO_GAME_SOON')
    fs.rmSync(adminRoot, { recursive: true, force: true })
  })

  maybe('runs a dry-run when a game starts in 30 minutes', () => {
    const adminRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'close-cap-'))
    const result = runWrapper({
      adminRoot,
      now: '2026-12-10T20:00:00-05:00',
      startTimes: {
        ...STARTS,
        games: [{ sport: 'nhl', startET: '2026-12-10T20:30:00-05:00' }],
      },
    })
    expect(result.stdout).not.toMatch(/SKIP_NO_GAME_SOON/)
    expect(result.status).toBe(0)
    const record = JSON.parse(fs.readFileSync(result.statusPath, 'utf8'))
    expect(record.mode).toBe('dry_run')
    expect(record.plannedCalls).toBe(4)
    fs.rmSync(adminRoot, { recursive: true, force: true })
  })

  maybe('skips quiet ET minutes 05-15', () => {
    const adminRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'close-cap-'))
    const result = runWrapper({
      adminRoot,
      now: '2026-12-10T20:10:00-05:00',
      startTimes: {
        ...STARTS,
        games: [{ sport: 'nhl', startET: '2026-12-10T20:40:00-05:00' }],
      },
    })
    expect(result.stdout).toMatch(/reason=quiet|CLOSE_CAPTURE_STATUS=skipped/)
    expect(result.status).toBe(0)
    const record = JSON.parse(fs.readFileSync(result.statusPath, 'utf8'))
    expect(record.mode).toBe('skip')
    expect(record.reason).toBe('quiet')
    fs.rmSync(adminRoot, { recursive: true, force: true })
  })

  maybe('override with NFL at 20:15 runs during quiet', () => {
    const adminRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'close-cap-'))
    const result = runWrapper({
      adminRoot,
      now: '2026-12-10T20:10:00-05:00',
      extraArgs: ['-NflKickoffOverride'],
      startTimes: {
        ...STARTS,
        games: [{ sport: 'nfl', startET: '2026-12-10T20:15:00-05:00' }],
      },
    })
    expect(result.stdout).not.toMatch(/SKIP_NO_GAME_SOON/)
    expect(result.status).toBe(0)
    const record = JSON.parse(fs.readFileSync(result.statusPath, 'utf8'))
    expect(record.mode).toBe('nfl_override')
    expect(record.plannedCalls).toBe(4)
    fs.rmSync(adminRoot, { recursive: true, force: true })
  })

  maybe('raises the cap when exhausted and a game is soon', () => {
    const adminRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'close-cap-'))
    const result = runWrapper({
      adminRoot,
      now: '2026-12-10T20:00:00-05:00',
      dryRun: false,
      usageText: '20\ncap=20\n',
      startTimes: {
        ...STARTS,
        games: [{ sport: 'nhl', startET: '2026-12-10T20:30:00-05:00' }],
      },
    })
    expect(result.stdout).toMatch(/CAP_RAISED from=20 to=40 reason=1 games within 40m/)
    expect(result.status).toBe(0)
    const usage = fs.readFileSync(result.usagePath, 'utf8')
    expect(usage).toMatch(/cap=40/)
    const record = JSON.parse(fs.readFileSync(result.statusPath, 'utf8'))
    expect(record.capRaised).toBe(true)
    expect(record.capRaisedTo).toBe(40)
    expect(record.mode).toBe('apply')
    fs.rmSync(adminRoot, { recursive: true, force: true })
  })

  maybe('does not raise when the cap is exhausted and no game is close', () => {
    const adminRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'close-cap-'))
    const result = runWrapper({
      adminRoot,
      now: '2026-12-10T20:00:00-05:00',
      dryRun: false,
      usageText: '20\ncap=20\n',
      startTimes: {
        ...STARTS,
        dayKey: '1999-01-01',
        games: [{ sport: 'nhl', startET: '2026-12-10T20:30:00-05:00' }],
      },
    })
    expect(result.stdout).toMatch(/START_TIMES_MISSING/)
    expect(result.stdout).toMatch(/CAP_EXHAUSTED_NO_RAISE/)
    expect(result.stdout).not.toMatch(/CAP_RAISED /)
    expect(result.status).toBe(0)
    const usage = fs.readFileSync(result.usagePath, 'utf8')
    expect(usage).toMatch(/^20\r?\ncap=20\r?\n/)
    const record = JSON.parse(fs.readFileSync(result.statusPath, 'utf8'))
    expect(record.capRaised).toBe(false)
    expect(record.reason).toBe('CAP_EXHAUSTED_NO_RAISE')
    fs.rmSync(adminRoot, { recursive: true, force: true })
  })
})
