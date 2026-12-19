import fs from 'node:fs'
import { appendJsonlToFile, withArchiveFileLock } from '../../lib/local-archive.js'
import {
  parseEspnNflSummary,
  writeNflBoxScoreArchive,
} from '../../lib/nfl-box-score-archive.js'
import { completedNflSummaryFixture } from '../fixtures/espn-nfl-boxscore.fixture.js'

const config = JSON.parse(process.argv[2] || '{}')

function waitForGo(goPath, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (!fs.existsSync(goPath)) {
    if (Date.now() > deadline) throw new Error(`go file not seen: ${goPath}`)
  }
}

function finish(payload, code = 0) {
  const line = `${JSON.stringify(payload)}\n`
  process.stdout.write(line, () => process.exit(code))
}

try {
  if (config.mode === 'hold-lock') {
    withArchiveFileLock(
      config.filePath,
      () => {
        if (config.readyPath) fs.writeFileSync(config.readyPath, String(process.pid), 'utf8')
        const until = Date.now() + (config.holdMs || 500)
        while (Date.now() < until) {
          // hold exclusive lock
        }
        return true
      },
      {
        waitMs: config.waitMs,
        staleMs: config.staleMs,
        pollMs: config.pollMs,
      }
    )
    finish({ ok: true, error: null, code: null })
  } else {
    if (config.readyPath) fs.writeFileSync(config.readyPath, String(process.pid), 'utf8')
    if (config.goPath) waitForGo(config.goPath, config.goTimeoutMs)

    if (config.mode === 'append') {
      const result = appendJsonlToFile(config.filePath, config.rows, {
        waitMs: config.waitMs,
        staleMs: config.staleMs,
        pollMs: config.pollMs,
      })
      finish({ ok: true, result, error: null, code: null })
    } else if (config.mode === 'write-nfl') {
      const raw = completedNflSummaryFixture()
      const normalized = parseEspnNflSummary(raw, { fetchedAt: config.fetchedAt })
      const result = writeNflBoxScoreArchive({
        archiveRoot: config.archiveRoot,
        raw,
        normalized,
      })
      finish({ ok: true, result, error: null, code: null })
    } else {
      throw new Error(`unknown mode ${config.mode}`)
    }
  }
} catch (error) {
  finish(
    {
      ok: false,
      result: null,
      error: error?.message || String(error),
      code: error?.code || null,
      name: error?.name || null,
    },
    1
  )
}
