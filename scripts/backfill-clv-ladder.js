#!/usr/bin/env node
/**
 * Optional backfill for two-sided close fields from already-stored
 * ClosingOdds rows. Does NOT invent entry ladders from the current board.
 *
 * Dry-run (default). Pass --apply to write. Do not run --apply from this
 * PR, CI, or a cloud agent. Never calls The Odds API.
 *
 *   node scripts/backfill-clv-ladder.js
 *   node scripts/backfill-clv-ladder.js --apply
 */

import { config } from 'dotenv'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createScriptSupabaseClient } from '../lib/supabase-script-client.js'
import { paginateSupabaseSelect } from '../lib/unplayed-game-grades.js'
import { GAME_LINE_SOURCE } from '../lib/game-lines.js'
import {
  loadShadowGameLineClosingOdds,
  matchShadowGameLineClosingOdds,
} from '../lib/game-line-shadow.js'
import { closeCapturePayload, hasCloseAlready } from '../lib/closing-line.js'
import { isMissingColumnError } from '../lib/grade-audit.js'

config({ path: '.env.local' })

export const BACKFILL_CLV_LADDER_USAGE = `Usage:
  node scripts/backfill-clv-ladder.js [--apply]

Dry-run (default). --apply writes closeOppositeOdds / closeMatchKind from
already-stored clvclose: ClosingOdds rows onto game-line picks that already
have a close. Does not invent entry ladders. Zero Odds API credits.
Do not run --apply from CI or this PR.
`

export function parseBackfillClvLadderArgs(argv = []) {
  const flags = new Set(argv.filter((arg) => String(arg).startsWith('--')))
  return {
    apply: flags.has('--apply'),
    help: flags.has('--help') || flags.has('-h'),
  }
}

export function formatBackfillClvLadderCounts(counts) {
  return [
    `clv-ladder backfill ${counts.apply ? 'APPLY' : 'DRY-RUN'}`,
    `candidates=${counts.candidates}`,
    `wouldWrite=${counts.wouldWrite}`,
    `written=${counts.written}`,
    `skippedNoOpposite=${counts.skippedNoOpposite}`,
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

export async function runBackfillClvLadder({
  argv = process.argv.slice(2),
  createClient = createScriptSupabaseClient,
  log = console,
} = {}) {
  const args = parseBackfillClvLadderArgs(argv)
  if (args.help) {
    log.log?.(BACKFILL_CLV_LADDER_USAGE)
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
      wouldWrite: 0,
      written: 0,
      skippedNoOpposite: 0,
    }
    log.log?.(formatBackfillClvLadderCounts(counts))
    return { exitCode: 0, args, counts, db: false }
  }

  const page = await paginateSupabaseSelect(() => (
    supabase
      .from('PropValidation')
      .select('id, propId, gameIdRef, sport, source, propType, prediction, threshold, odds, notes, closeOdds, closeLine, closeOppositeOdds, closeMatchKind, homeTeam, awayTeam')
      .eq('source', GAME_LINE_SOURCE)
      .in('propType', ['moneyline', 'total', 'totals', 'h2h', 'ml'])
      .order('id', { ascending: true })
  ))
  if (page.error) {
    if (isMissingColumnError(page.error)) {
      log.log?.('⚠️ 015 columns not applied yet. Nothing to backfill.')
      const counts = {
        apply: args.apply,
        candidates: 0,
        wouldWrite: 0,
        written: 0,
        skippedNoOpposite: 0,
      }
      log.log?.(formatBackfillClvLadderCounts(counts))
      return { exitCode: 0, args, counts, error: page.error }
    }
    log.error?.(`❌ Query error: ${page.error.message}`)
    return { exitCode: 1, args, error: page.error }
  }

  const picks = (page.rows || []).filter((row) => (
    hasCloseAlready(row) && row.closeOppositeOdds == null
  ))
  const games = await loadGames(supabase, picks.map((row) => row.gameIdRef))
  const gamesById = new Map(games.map((game) => [String(game.id), game]))
  const closing = await loadShadowGameLineClosingOdds(supabase, picks.map((row) => row.gameIdRef))
  if (closing.error) {
    log.error?.(`❌ ClosingOdds query: ${closing.error.message}`)
    return { exitCode: 1, args, error: closing.error }
  }

  let wouldWrite = 0
  let written = 0
  let skippedNoOpposite = 0
  for (const pick of picks) {
    const game = gamesById.get(String(pick.gameIdRef)) || null
    const quote = matchShadowGameLineClosingOdds(pick, closing.rows || [], game, {
      allowNearest: false,
    })
    const patch = quote?.sameLine ? closeCapturePayload(quote) : null
    if (!patch || patch.closeOppositeOdds == null || patch.closeMatchKind !== 'same_line') {
      skippedNoOpposite += 1
      continue
    }
    wouldWrite += 1
    if (!args.apply) continue
    const { error } = await supabase
      .from('PropValidation')
      .update({
        closeOppositeOdds: patch.closeOppositeOdds,
        closeOppositeNumBooks: patch.closeOppositeNumBooks,
        closeMatchKind: 'same_line',
      })
      .eq('id', pick.id)
      .is('closeOppositeOdds', null)
    if (error) {
      log.error?.(`  ❌ ${pick.id}: ${error.message}`)
      continue
    }
    written += 1
  }

  const counts = {
    apply: args.apply,
    candidates: picks.length,
    wouldWrite,
    written: args.apply ? written : 0,
    skippedNoOpposite,
  }
  log.log?.(formatBackfillClvLadderCounts(counts))
  log.log?.('Entry ladders are forward-only and are never backfilled from the live board.')
  return { exitCode: 0, args, counts, db: true }
}

function invokedDirectly() {
  try {
    return resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  runBackfillClvLadder().then((result) => {
    process.exit(result.exitCode || 0)
  }).catch((error) => {
    console.error('⚠️ backfill-clv-ladder failed:', error.message)
    process.exit(1)
  })
}
