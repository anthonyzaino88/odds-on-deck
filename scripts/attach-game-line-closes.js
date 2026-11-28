#!/usr/bin/env node
/**
 * Attach stored clvclose: ClosingOdds rows to game-line PropValidation
 * picks that are missing closeOdds / closeLine / closeCapturedAt.
 *
 * Matches same game + market + line. Skips book=attempted placeholders.
 * Dry-run (default) prints counts only. --apply writes.
 *
 *   node scripts/attach-game-line-closes.js
 *   node scripts/attach-game-line-closes.js --apply
 *
 * Never calls The Odds API. Does not change public eligibility.
 */

import { config } from 'dotenv'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createScriptSupabaseClient } from '../lib/supabase-script-client.js'
import { paginateSupabaseSelect } from '../lib/unplayed-game-grades.js'
import { GAME_LINE_SOURCE } from '../lib/game-lines.js'
import {
  attachShadowGameLineCloses,
  loadShadowGameLineClosingOdds,
} from '../lib/game-line-shadow.js'
import { hasCloseAlready } from '../lib/closing-line.js'
import { isMissingColumnError } from '../lib/grade-audit.js'

config({ path: '.env.local' })

export const ATTACH_GAME_LINE_CLOSES_USAGE = `Usage:
  node scripts/attach-game-line-closes.js [--apply]

Dry-run (default) prints counts only. --apply writes closeOdds from
matching clvclose: ClosingOdds rows (same game, market, line).
Zero Odds API credits.
`

const GAME_LINE_CLOSE_SELECT = [
  'id',
  'propId',
  'gameIdRef',
  'sport',
  'source',
  'propType',
  'prediction',
  'threshold',
  'odds',
  'notes',
  'closeOdds',
  'closeLine',
  'closeBook',
  'closeCapturedAt',
].join(', ')

export function parseAttachGameLineClosesArgs(argv = []) {
  const flags = new Set(argv.filter((arg) => String(arg).startsWith('--')))
  return {
    apply: flags.has('--apply'),
    help: flags.has('--help') || flags.has('-h'),
  }
}

function missingClose(row) {
  return row?.closeOdds == null && !row?.closeLine && !row?.closeCapturedAt
}

export function formatAttachGameLineClosesCounts(counts) {
  return [
    `game-line close attach ${counts.apply ? 'APPLY' : 'DRY-RUN'}`,
    `candidates=${counts.candidates}`,
    `alreadyClosed=${counts.alreadyClosed}`,
    `matched=${counts.matched}`,
    `unmatched=${counts.unmatched}`,
    `written=${counts.written}`,
  ].join(' ')
}

async function loadGames(supabase, ids) {
  const unique = [...new Set((ids || []).filter(Boolean))]
  if (!unique.length) return []
  const page = await paginateSupabaseSelect(() => (
    supabase
      .from('Game')
      .select('id, sport, home:Team!Game_homeId_fkey(abbr), away:Team!Game_awayId_fkey(abbr)')
      .in('id', unique)
      .order('id', { ascending: true })
  ))
  if (page.error) return []
  return page.rows || []
}

export async function runAttachGameLineCloses({
  argv = process.argv.slice(2),
  createClient = createScriptSupabaseClient,
  log = console,
} = {}) {
  const args = parseAttachGameLineClosesArgs(argv)
  if (args.help) {
    log.log?.(ATTACH_GAME_LINE_CLOSES_USAGE)
    return { exitCode: 0, args, counts: null }
  }

  let supabase
  try {
    supabase = createClient()
  } catch (error) {
    log.log?.(`⚠️ No database (${error.message}).`)
    const counts = {
      apply: args.apply,
      candidates: 0,
      alreadyClosed: 0,
      matched: 0,
      unmatched: 0,
      written: 0,
    }
    log.log?.(formatAttachGameLineClosesCounts(counts))
    return { exitCode: 0, args, counts, db: false }
  }

  const page = await paginateSupabaseSelect(() => (
    supabase
      .from('PropValidation')
      .select(GAME_LINE_CLOSE_SELECT)
      .eq('source', GAME_LINE_SOURCE)
      .in('propType', ['moneyline', 'total', 'totals', 'h2h', 'ml'])
      .order('id', { ascending: true })
  ))
  if (page.error) {
    if (isMissingColumnError(page.error)) {
      log.log?.('⚠️ closeOdds columns not applied yet. Nothing to attach.')
      const counts = {
        apply: args.apply,
        candidates: 0,
        alreadyClosed: 0,
        matched: 0,
        unmatched: 0,
        written: 0,
      }
      log.log?.(formatAttachGameLineClosesCounts(counts))
      return { exitCode: 0, args, counts, error: page.error }
    }
    log.error?.(`❌ Query error: ${page.error.message}`)
    return { exitCode: 1, args, error: page.error }
  }

  const picks = page.rows || []
  const alreadyClosed = picks.filter((row) => hasCloseAlready(row)).length
  const missing = picks.filter(missingClose)
  const gameIds = missing.map((row) => row.gameIdRef)
  const games = await loadGames(supabase, gameIds)
  const closing = await loadShadowGameLineClosingOdds(supabase, gameIds)
  if (closing.error) {
    log.error?.(`❌ ClosingOdds query: ${closing.error.message}`)
    return { exitCode: 1, args, error: closing.error }
  }

  const silent = args.apply
    ? log
    : { log() {}, error: log.error?.bind(log) || (() => {}) }

  const attached = await attachShadowGameLineCloses({
    supabase,
    picks: missing,
    closingOddsRows: closing.rows || [],
    games,
    apply: args.apply,
    overwrite: false,
    log: silent,
  })

  const counts = {
    apply: args.apply,
    candidates: missing.length,
    alreadyClosed,
    matched: attached.length,
    unmatched: Math.max(0, missing.length - attached.length),
    written: args.apply ? attached.filter((row) => !row.dryRun).length : 0,
  }
  log.log?.(formatAttachGameLineClosesCounts(counts))
  return { exitCode: 0, args, counts, attached, db: true }
}

function invokedDirectly() {
  try {
    return resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  runAttachGameLineCloses().then((result) => {
    process.exit(result.exitCode || 0)
  }).catch((error) => {
    console.error('⚠️ attach-game-line-closes failed:', error.message)
    process.exit(1)
  })
}
