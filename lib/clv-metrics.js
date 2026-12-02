/**
 * Two-sided CLV metrics: no-vig market movement vs line-shopping value.
 *
 * Does not call The Odds API. Does not impute missing ladders. Old rows
 * without entry-ladder columns report as pre-ladder (n/a), never filled
 * from probability, notes, or a later board tick.
 */

import {
  bestClosingQuote,
  consensusClosingQuote,
  uniqueQuoteBooks,
} from './quote-consensus.js'
import { impliedProbabilityFromOdds, toAmericanOdds } from './odds-units.js'
import { parseRecordInstant } from './parse-record-instant.js'
import { isMissingNamedColumnError, omitFields } from './grade-audit.js'

export const ENTRY_LADDER_FIELDS = Object.freeze([
  'entryBestOdds',
  'entryBestBook',
  'entryMedianOdds',
  'entryOppBestOdds',
  'entryOppMedianOdds',
  'entryLadderNumBooks',
  'entryLadderCapturedAt',
])

export const CLOSE_SIDES_FIELDS = Object.freeze([
  'closeOppositeOdds',
  'closeOppositeNumBooks',
  'closeMatchKind',
])

export const CLOSE_MATCH_SAME_LINE = 'same_line'
export const CLOSE_MATCH_NEAREST_LINE = 'nearest_line'
export const PRE_LADDER_LABEL = 'n/a (pre-ladder)'

function roundedAmerican(odds) {
  const american = toAmericanOdds(odds)
  if (american == null || !Number.isFinite(american)) return null
  return Math.round(american)
}

function isoTimestamp(value) {
  if (value == null || value === '') return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }
  const parsed = parseRecordInstant(value)
  return parsed ? parsed.toISOString() : null
}

function parseQuoteList(value) {
  if (value == null) return null
  if (Array.isArray(value)) return value.length ? value : null
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) && parsed.length ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

export function quotesToSideQuotes(quotes) {
  const parsed = parseQuoteList(quotes)
  if (!parsed) return []
  return parsed.map((quote) => ({
    odds: quote.odds ?? quote.american ?? quote.price ?? quote.decimal,
    book: quote.book || quote.bookmaker || null,
    lastUpdate: quote.lastUpdate ?? quote.last_update ?? null,
    threshold: quote.threshold ?? quote.point ?? null,
  })).filter((quote) => toAmericanOdds(quote.odds) != null)
}

/**
 * Standard multiplicative de-vig: p_fair = q_side / (q_side + q_opp).
 * Returns null when either American price is missing or unusable.
 */
export function noVigProbability(sideOdds, oppositeOdds) {
  const qSide = impliedProbabilityFromOdds(sideOdds)
  const qOpp = impliedProbabilityFromOdds(oppositeOdds)
  if (qSide == null || qOpp == null) return null
  const sum = qSide + qOpp
  if (!(sum > 0)) return null
  return qSide / sum
}

/**
 * Market-movement CLV: no-vig median at entry vs no-vig close.
 * Positive = close fair prob of our side is higher than at entry
 * (we locked a better number than the close).
 */
export function marketMovementClv(entryMedianOdds, entryOppMedianOdds, closeOdds, closeOppositeOdds) {
  const entry = noVigProbability(entryMedianOdds, entryOppMedianOdds)
  const close = noVigProbability(closeOdds, closeOppositeOdds)
  if (entry == null || close == null) {
    return { clvProb: null, beatClose: null, entryNoVig: entry, closeNoVig: close }
  }
  return {
    clvProb: close - entry,
    beatClose: close > entry,
    entryNoVig: entry,
    closeNoVig: close,
  }
}

/**
 * Line-shopping value: best entry vs median entry on the same side.
 * Positive = the recorded best price is better than the cross-book median.
 * One-sided on purpose — shopping is not a two-way close comparison.
 */
export function lineShoppingValue(bestOdds, medianOdds) {
  const bestImplied = impliedProbabilityFromOdds(bestOdds)
  const medianImplied = impliedProbabilityFromOdds(medianOdds)
  if (bestImplied == null || medianImplied == null) {
    return { shopProb: null, bestImplied, medianImplied }
  }
  return {
    shopProb: medianImplied - bestImplied,
    bestImplied,
    medianImplied,
  }
}

export function hasEntryLadder(row) {
  if (!row || typeof row !== 'object') return false
  return row.entryMedianOdds != null && row.entryLadderCapturedAt
}

export function missingEntryBook(row) {
  if (!row || typeof row !== 'object') return true
  const book = row.entryBook ?? row.entryBestBook
  return book == null || String(book).trim() === ''
}

export function closeCapturedAfterStart(row, game) {
  const captured = parseRecordInstant(row?.closeCapturedAt)
  const start = parseRecordInstant(game?.date || game?.gameDate || game?.gameTime || row?.gameDate)
  if (!captured || !start) return false
  return captured.getTime() >= start.getTime()
}

function quoteUpdatedAt(quotes, fallback) {
  const stamps = (quotes || [])
    .map((quote) => isoTimestamp(quote?.lastUpdate ?? quote?.last_update))
    .filter(Boolean)
    .map((iso) => Date.parse(iso))
    .filter((ms) => Number.isFinite(ms))
  if (stamps.length) return new Date(Math.max(...stamps)).toISOString()
  return isoTimestamp(fallback)
}

/**
 * Best + median + opposite ladder from already-fetched same-line quotes.
 * Never invents prices. Opposite fields stay null when that side is absent.
 */
export function entryLadderFromQuotes(sideQuotes, oppositeQuotes = [], capturedAt = null) {
  const side = quotesToSideQuotes(sideQuotes)
  const opposite = quotesToSideQuotes(oppositeQuotes)
  const best = bestClosingQuote(side)
  const median = consensusClosingQuote(side)
  if (!best && !median) return null
  const oppBest = bestClosingQuote(opposite)
  const oppMedian = consensusClosingQuote(opposite)
  const books = uniqueQuoteBooks(side)
  return {
    entryBestOdds: roundedAmerican(best?.odds),
    entryBestBook: best?.book ? String(best.book).slice(0, 64) : null,
    entryMedianOdds: roundedAmerican(median?.odds),
    entryOppBestOdds: roundedAmerican(oppBest?.odds),
    entryOppMedianOdds: roundedAmerican(oppMedian?.odds),
    entryLadderNumBooks: books || (side.length ? side.length : null),
    entryLadderCapturedAt: quoteUpdatedAt(side, capturedAt) || isoTimestamp(capturedAt),
  }
}

export function attachEntryLadder(row, ladder) {
  if (!row || typeof row !== 'object') return row
  if (!ladder || typeof ladder !== 'object') return row
  const next = { ...row }
  for (const key of ENTRY_LADDER_FIELDS) {
    if (ladder[key] !== undefined) next[key] = ladder[key]
  }
  return next
}

export function withoutEntryLadderFields(payload) {
  return omitFields(payload, ENTRY_LADDER_FIELDS)
}

export function withoutCloseSidesFields(payload) {
  return omitFields(payload, CLOSE_SIDES_FIELDS)
}

export function isMissingEntryLadderColumnError(error) {
  return isMissingNamedColumnError(error, ENTRY_LADDER_FIELDS)
}

let entryLadderColumnsMissing = false

export function resetEntryLadderColumnCache() {
  entryLadderColumnsMissing = false
}

export async function writeWithOptionalEntryLadder(doWrite, payload) {
  const firstPayload = entryLadderColumnsMissing ? withoutEntryLadderFields(payload) : payload
  const first = await doWrite(firstPayload)
  if (!first?.error) return first
  if (entryLadderColumnsMissing) return first
  if (!isMissingEntryLadderColumnError(first.error)) return first
  entryLadderColumnsMissing = true
  return doWrite(withoutEntryLadderFields(payload))
}

export function oppositePropPick(pick) {
  const side = String(pick || '').toLowerCase().trim()
  if (side === 'over') return 'under'
  if (side === 'under') return 'over'
  if (side === 'home') return 'away'
  if (side === 'away') return 'home'
  return null
}

export function resultBucket(result) {
  const value = String(result || '').toLowerCase().trim()
  if (['correct', 'win', 'won', 'hit'].includes(value)) return 'correct'
  if (['incorrect', 'loss', 'lost', 'lose'].includes(value)) return 'incorrect'
  if (['push', 'pushed', 'void', 'voided'].includes(value)) return 'push'
  return 'other'
}

export function emptyResultCounts() {
  return { correct: 0, incorrect: 0, push: 0, other: 0 }
}

export function formatProbPoints(value) {
  if (value == null || !Number.isFinite(Number(value))) return PRE_LADDER_LABEL
  const n = Number(value)
  return `${n >= 0 ? '+' : ''}${(n * 100).toFixed(2)}pp`
}

export function formatBeatPct(value) {
  if (value == null || !Number.isFinite(Number(value))) return PRE_LADDER_LABEL
  return `${(Number(value) * 100).toFixed(1)}%`
}
