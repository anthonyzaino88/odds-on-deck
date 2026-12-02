#!/usr/bin/env node
/**
 * Read-only Published CLV report.
 *
 *   node scripts/report-published-clv.js
 *   npm run report:published-clv
 *
 * Uses createScriptSupabaseClient. Never writes. Never calls The Odds API.
 *
 * Prints three separate metrics:
 *   (a) market-movement CLV = no-vig median at entry vs no-vig close
 *   (b) line-shopping value = best entry vs median entry
 *   (c) legacy best-price vs median close (one-sided)
 * Old rows without ladder data show as n/a (pre-ladder) and are never imputed.
 */

import { config } from 'dotenv'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createScriptSupabaseClient } from '../lib/supabase-script-client.js'
import { paginateSupabaseSelect } from '../lib/unplayed-game-grades.js'
import {
  PUBLISHED_STATS_PREFILTER,
  PUBLISHED_STATS_SELECT,
  applyShadowPublishedNotesExclusion,
  filterPublishedPicks,
  isPrivateShadowPublished,
} from '../lib/published-picks.js'
import { isMissingColumnError } from '../lib/grade-audit.js'
import { summarizePublishedClv } from '../lib/closing-line.js'
import { GAME_LINE_SOURCE, gameLineMarketType } from '../lib/game-lines.js'
import {
  PRE_LADDER_LABEL,
  formatBeatPct,
  formatProbPoints,
} from '../lib/clv-metrics.js'

config({ path: '.env.local' })

const LADDER_SELECT_FIELDS = [
  'entryBook',
  'entryBestOdds',
  'entryBestBook',
  'entryMedianOdds',
  'entryOppBestOdds',
  'entryOppMedianOdds',
  'entryLadderNumBooks',
  'entryLadderCapturedAt',
  'closeOppositeOdds',
  'closeOppositeNumBooks',
  'closeMatchKind',
]

export const CLOSE_SELECT = `${PUBLISHED_STATS_SELECT}, closeOdds, closeLine, closeBook, closeCapturedAt, ${LADDER_SELECT_FIELDS.join(', ')}`
export const CLOSE_SELECT_NO_LADDER = `${PUBLISHED_STATS_SELECT}, closeOdds, closeLine, closeBook, closeCapturedAt, entryBook`

function formatResultCounts(counts) {
  const bag = counts || {}
  return `${bag.correct || 0} correct / ${bag.incorrect || 0} incorrect / ${bag.push || 0} push`
}

export function formatClvSummary(summary) {
  const avg = summary.avgClvProb == null
    ? 'n/a'
    : `${summary.avgClvProb >= 0 ? '+' : ''}${(summary.avgClvProb * 100).toFixed(2)}pp`
  const beat = summary.pctBeatClose == null
    ? 'n/a'
    : `${(summary.pctBeatClose * 100).toFixed(1)}%`
  const movement = summary.movementSample
    ? formatProbPoints(summary.movementAvgClvProb)
    : PRE_LADDER_LABEL
  const shopping = summary.shoppingSample
    ? formatProbPoints(summary.shoppingAvgProb)
    : PRE_LADDER_LABEL
  const line = `${summary.sameLine} same-line close / ${summary.sample} Published   `
    + `legacy best-price vs median close (one-sided) ${avg}   beat close ${beat}   `
    + `(${summary.beatClose} beat / ${summary.sameLine - summary.beatClose} worse)`
  return {
    line,
    avg,
    beat,
    movement,
    shopping,
    details: [
      `market-movement CLV (no-vig median vs no-vig close): ${movement}`
        + (summary.movementSample
          ? `   n=${summary.movementSample}   beat close ${formatBeatPct(summary.movementPctBeatClose)}`
          : ''),
      `line-shopping value (best entry vs median entry): ${shopping}`
        + (summary.shoppingSample ? `   n=${summary.shoppingSample}` : ''),
      `legacy best-price vs median close (one-sided): ${avg}   beat close ${beat}`,
      `line moved: ${summary.lineMoved}  ${formatResultCounts(summary.lineMovedResults)}  (kept in report, excluded from CLV)`,
      `post-start close (excluded from CLV): ${summary.postStartClose || 0}`,
      `missing entryBook: ${summary.missingEntryBook || 0}`,
      `missing opposite close: ${summary.missingOppositeClose || 0}`,
      `n/a (pre-ladder): ${summary.preLadder || 0}`,
    ],
  }
}

async function loadGameStarts(supabase, rows) {
  const ids = [...new Set((rows || []).map((row) => row.gameIdRef).filter(Boolean))]
  if (!ids.length) return new Map()
  const page = await paginateSupabaseSelect(() => (
    supabase
      .from('Game')
      .select('id, date, status')
      .in('id', ids)
      .order('id', { ascending: true })
  ))
  if (page.error) return new Map()
  const map = new Map()
  for (const game of page.rows || []) {
    if (game?.id) map.set(String(game.id), game)
  }
  return map
}

export async function runReportPublishedClv({
  createClient = createScriptSupabaseClient,
  log = console,
} = {}) {
  const supabase = createClient()

  async function load(select) {
    return paginateSupabaseSelect(() => applyShadowPublishedNotesExclusion(
      supabase
        .from('PropValidation')
        .select(select)
        .eq('status', 'completed')
        .in('sport', PUBLISHED_STATS_PREFILTER.sports)
        .eq('source', PUBLISHED_STATS_PREFILTER.source)
        .gt('edge', PUBLISHED_STATS_PREFILTER.edgeGreaterThan)
        .gte('qualityScore', PUBLISHED_STATS_PREFILTER.minQuality)
        .not('propType', 'in', '(moneyline,total,totals,h2h,ml)'),
    ).order('id', { ascending: true }))
  }

  let page = await load(CLOSE_SELECT)
  if (page.error && isMissingColumnError(page.error)) {
    page = await load(CLOSE_SELECT_NO_LADDER)
  }
  if (page.error && isMissingColumnError(page.error)) {
    log.log('⚠️ closeOdds columns not applied yet (run 007 SQL). Reporting zeros.')
    page = await load(PUBLISHED_STATS_SELECT)
  }
  if (page.error) {
    log.error(`❌ Query error: ${page.error.message}`)
    return { exitCode: 1, summary: summarizePublishedClv([]) }
  }

  const published = filterPublishedPicks(page.rows || [])
  const gamesById = await loadGameStarts(supabase, published)
  const summary = summarizePublishedClv(published, { gamesById })
  const formatted = formatClvSummary(summary)

  log.log('\n📈 PUBLISHED CLV (read-only)')
  log.log('='.repeat(60))
  log.log(formatted.line)
  for (const detail of formatted.details) log.log(detail)
  log.log('Headline legacy CLV uses same-line closes only (closeLine = recorded line).')
  log.log('Line-moved rows stay in the report with count and result; they are excluded from CLV averages.')
  log.log('Post-start closes are flagged and excluded from CLV. Pre-ladder rows are never imputed.')
  log.log('Does not write. Does not call The Odds API.')

  const gameLinePage = await paginateSupabaseSelect(() => (
    supabase
      .from('PropValidation')
      .select(CLOSE_SELECT)
      .eq('status', 'completed')
      .eq('source', GAME_LINE_SOURCE)
      .in('propType', ['moneyline', 'total', 'totals', 'h2h', 'ml'])
      .order('id', { ascending: true })
  ))
  let gameLineGroups = []
  if (gameLinePage.error && isMissingColumnError(gameLinePage.error)) {
    const fallback = await paginateSupabaseSelect(() => (
      supabase
        .from('PropValidation')
        .select(CLOSE_SELECT_NO_LADDER)
        .eq('status', 'completed')
        .eq('source', GAME_LINE_SOURCE)
        .in('propType', ['moneyline', 'total', 'totals', 'h2h', 'ml'])
        .order('id', { ascending: true })
    ))
    if (!fallback.error) gameLinePage.rows = fallback.rows
    else if (!isMissingColumnError(fallback.error)) {
      log.log(`⚠️ private game-line CLV skipped: ${fallback.error.message}`)
    }
  }
  if (!gameLinePage.error || gameLinePage.rows) {
    const privateLines = (gameLinePage.rows || []).filter((row) => (
      isPrivateShadowPublished(row) || String(row.sport || '').toLowerCase() === 'nhl'
    ))
    const gameStarts = await loadGameStarts(supabase, privateLines)
    const grouped = new Map()
    for (const row of privateLines) {
      const sport = String(row.sport || 'unknown').toLowerCase()
      const market = gameLineMarketType(row) || String(row.propType || 'line').toLowerCase()
      const key = `${sport}:${market}`
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key).push(row)
    }
    gameLineGroups = [...grouped.entries()].map(([key, rows]) => {
      const [sport, market] = key.split(':')
      return {
        sport,
        market,
        summary: summarizePublishedClv(rows, { gamesById: gameStarts }),
        n: rows.length,
      }
    })
    log.log('\n📈 PRIVATE GAME-LINE CLV (not mixed into Published figures)')
    log.log('='.repeat(60))
    if (!gameLineGroups.length) {
      log.log('n=0  (no private moneyline/total game-line rows with the shadow tag)')
    }
    for (const group of gameLineGroups) {
      const formattedGroup = formatClvSummary(group.summary)
      log.log(`${group.sport.toUpperCase()} ${group.market}  n=${group.n}  ${formattedGroup.line}`)
      for (const detail of formattedGroup.details) {
        log.log(`  ${detail}`)
      }
    }
    log.log('Private section only. Never added to the Published headline above.')
  } else if (gameLinePage.error && !isMissingColumnError(gameLinePage.error)) {
    log.log(`⚠️ private game-line CLV skipped: ${gameLinePage.error.message}`)
  }

  return { exitCode: 0, summary, published, gameLineGroups }
}

function invokedDirectly() {
  try {
    return resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  runReportPublishedClv().then((result) => {
    process.exit(result.exitCode)
  }).catch((error) => {
    console.error('Fatal:', error)
    process.exit(1)
  })
}
