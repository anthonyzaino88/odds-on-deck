/**
 * Game-line quote mapping, consensus pick prices, and lock-clock helpers.
 *
 * ClosingOdds is stored with snake_case columns (price_home / price_away).
 * Odds uses camelCase. The walk-forward harness and shadow recorder both
 * need one pair of American prices per market, from a stable book — not
 * whichever row happened to be written last.
 *
 * Price source: median consensus across books at the latest same-timestamp
 * capture, using CLOSE_QUOTE_BOOK_ORDER for even-count ties. Both sides
 * come from that one book so home/away (or over/under) stay synchronized.
 */

import { isAttemptedClosingOddsBook } from './closing-line.js'
import { CLOSE_QUOTE_BOOK_ORDER, consensusClosingQuote } from './quote-consensus.js'
import { attachEntryLadder, entryLadderFromQuotes, oppositePropPick } from './clv-metrics.js'
import {
  LOCK_QUOTE_MAX_AGE_MS,
  PICK_LOCK_LEAD_MS,
} from './game-line-model-rules.js'
import { LINE_SHOP_STALE_AFTER_MS } from './line-shopping.js'
import { frozenStartMs, parseTimestamp } from './nfl-pregame-features.js'
import { impliedProbabilityFromOdds, toAmericanOdds } from './odds-units.js'

const ET = 'America/New_York'
const CLVCLOSE_PREFIX = 'clvclose:'

export const LOCK_RULE_MORNING_ET = 'morning-et'
export const LOCK_RULE_T_MINUS_60 = 't-minus-60'
export const DEFAULT_LOCK_RULE = LOCK_RULE_MORNING_ET
export const MORNING_LOCK_HOUR_ET = 8
export const MORNING_LOCK_MINUTE_ET = 30

export const GAME_LINE_PRICE_HOME_NOTES_PREFIX = 'priceHome:'
export const GAME_LINE_PRICE_AWAY_NOTES_PREFIX = 'priceAway:'
export const GAME_LINE_PRICE_OVER_NOTES_PREFIX = 'priceOver:'
export const GAME_LINE_PRICE_UNDER_NOTES_PREFIX = 'priceUnder:'
export const GAME_LINE_ENTRY_BOOK_NOTES_PREFIX = 'entryBook:'

export const GAME_LINE_QUOTE_SOURCE_NOTE = [
  'Game-line pick prices use median consensus across books at the latest',
  'same-timestamp capture (CLOSE_QUOTE_BOOK_ORDER ties), not the newest row.',
].join(' ')

export function normalizeMarketName(market) {
  const value = String(market || '').toLowerCase().trim()
  if (value === 'h2h' || value === 'ml' || value === 'moneyline') return 'moneyline'
  if (value === 'total' || value === 'totals') return 'totals'
  if (value === 'spread' || value === 'spreads' || value === 'puckline' || value === 'puck_line') {
    return 'spreads'
  }
  return value || null
}

export function oddsMarketKey(market) {
  const value = normalizeMarketName(market)
  if (value === 'moneyline') return 'h2h'
  return value
}

function finitePrice(...values) {
  for (const value of values) {
    if (value == null || value === '') continue
    const american = toAmericanOdds(value)
    if (Number.isFinite(american)) return american
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return null
}

function finiteLine(...values) {
  for (const value of values) {
    if (value == null || value === '') continue
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return null
}

/**
 * Map ClosingOdds snake_case (and mixed Odds rows) onto the camelCase
 * fields the harness and shadow recorder read. Totals: Over = price_away,
 * Under = price_home — same pin as close capture.
 */
export function normalizeGameLineOddsRow(row) {
  if (!row || typeof row !== 'object') return row
  const market = normalizeMarketName(row.market)
  const priceHome = finitePrice(row.priceHome, row.price_home, row.priceUnder)
  const priceAway = finitePrice(row.priceAway, row.price_away, row.priceOver)
  const priceOver = finitePrice(
    row.priceOver,
    row.price_over,
    market === 'totals' ? (row.priceAway ?? row.price_away) : null,
  )
  const priceUnder = finitePrice(
    row.priceUnder,
    row.price_under,
    market === 'totals' ? (row.priceHome ?? row.price_home) : null,
  )
  const total = finiteLine(row.total, row.line)
  const spread = finiteLine(row.spread, market === 'spreads' ? row.line : null)
  const quotedAt = row.quotedAt || row.quoted_at || null
  const snapshotAt = row.snapshotAt || row.snapshot_at || null
  const ts = row.ts || snapshotAt || null
  return {
    ...row,
    gameId: row.gameId || row.game_id || null,
    market: row.market,
    book: row.book || null,
    priceHome,
    priceAway,
    priceOver: market === 'totals' ? (priceOver ?? priceAway) : priceOver,
    priceUnder: market === 'totals' ? (priceUnder ?? priceHome) : priceUnder,
    total,
    spread,
    line: market === 'totals' ? total : (market === 'spreads' ? spread : row.line ?? null),
    quotedAt,
    snapshotAt,
    ts,
  }
}

export function quoteMs(row) {
  return parseTimestamp(row?.quotedAt || row?.quoted_at)
}

export function captureMs(row) {
  return parseTimestamp(row?.ts || row?.snapshotAt || row?.snapshot_at || row?.capturedAt)
}

export function hasPairedPrices(row, market) {
  const normalized = normalizeGameLineOddsRow(row)
  const key = normalizeMarketName(market || normalized?.market)
  if (key === 'totals') {
    return Number.isFinite(Number(normalized?.priceHome))
      && Number.isFinite(Number(normalized?.priceAway))
      && Number.isFinite(Number(normalized?.total ?? normalized?.line))
  }
  if (key === 'spreads') {
    return Number.isFinite(Number(normalized?.priceHome))
      && Number.isFinite(Number(normalized?.priceAway))
      && Number.isFinite(Number(normalized?.spread ?? normalized?.line))
  }
  return Number.isFinite(Number(normalized?.priceHome))
    && Number.isFinite(Number(normalized?.priceAway))
}

export function sidePrice(row, side, market) {
  const normalized = normalizeGameLineOddsRow(row)
  const key = normalizeMarketName(market || normalized?.market)
  if (key === 'totals') {
    if (side === 'over' || side === 'away') {
      return finitePrice(normalized.priceAway, normalized.priceOver)
    }
    return finitePrice(normalized.priceHome, normalized.priceUnder)
  }
  if (side === 'away' || side === 'under') return finitePrice(normalized.priceAway)
  return finitePrice(normalized.priceHome)
}

export function rowLine(row, market) {
  const normalized = normalizeGameLineOddsRow(row)
  const key = normalizeMarketName(market || normalized?.market)
  if (key === 'totals') return finiteLine(normalized.total, normalized.line)
  if (key === 'spreads') return finiteLine(normalized.spread, normalized.line)
  return null
}

export function isUnitProbability(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 && n <= 1
}

export function noVigPair(priceSide, priceOther) {
  const qSide = impliedProbabilityFromOdds(priceSide)
  const qOther = impliedProbabilityFromOdds(priceOther)
  if (qSide == null || qOther == null) return null
  const sum = qSide + qOther
  if (!(sum > 0)) return null
  return {
    side: qSide / sum,
    other: qOther / sum,
    underround: sum <= 1,
    sum,
    vigSide: qSide,
    vigOther: qOther,
  }
}

export function vigImpliedPair(priceSide, priceOther) {
  const qSide = impliedProbabilityFromOdds(priceSide)
  const qOther = impliedProbabilityFromOdds(priceOther)
  if (qSide == null && qOther == null) return null
  return { side: qSide, other: qOther }
}

function bookRank(book) {
  const key = String(book || '').toLowerCase().trim()
  const index = CLOSE_QUOTE_BOOK_ORDER.indexOf(key)
  return index === -1 ? CLOSE_QUOTE_BOOK_ORDER.length : index
}

function etDateParts(startMs) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ET,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(startMs))
  const get = (type) => parts.find((part) => part.type === type)?.value
  const year = get('year')
  const month = get('month')
  const day = get('day')
  if (!year || !month || !day) return null
  return { year, month, day }
}

/**
 * UTC instant for an America/New_York civil wall clock. Probes EDT then EST
 * so 8:30 AM stays 8:30 on DST transition days.
 */
export function etCivilToUtcMs(year, month, day, hour, minute) {
  const y = String(year).padStart(4, '0')
  const m = String(month).padStart(2, '0')
  const d = String(day).padStart(2, '0')
  const hh = String(hour).padStart(2, '0')
  const mm = String(minute).padStart(2, '0')
  const key = `${y}-${m}-${d}`
  const candidates = [
    new Date(`${key}T${hh}:${mm}:00-04:00`),
    new Date(`${key}T${hh}:${mm}:00-05:00`),
  ]
  for (const instant of candidates) {
    if (Number.isNaN(instant.getTime())) continue
    const seenDate = instant.toLocaleDateString('en-CA', { timeZone: ET })
    const clock = new Intl.DateTimeFormat('en-US', {
      timeZone: ET,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(instant)
    let seenHour = Number(clock.find((part) => part.type === 'hour')?.value)
    if (seenHour === 24) seenHour = 0
    const seenMinute = Number(clock.find((part) => part.type === 'minute')?.value)
    if (seenDate === key && seenHour === Number(hour) && seenMinute === Number(minute)) {
      return instant.getTime()
    }
  }
  const fallback = candidates.find((instant) => !Number.isNaN(instant.getTime()))
  return fallback ? fallback.getTime() : null
}

export function morningLockDeadlineMs(game, {
  hour = MORNING_LOCK_HOUR_ET,
  minute = MORNING_LOCK_MINUTE_ET,
} = {}) {
  const start = frozenStartMs(game)
  if (start == null) return null
  const parts = etDateParts(start)
  if (!parts) return null
  return etCivilToUtcMs(parts.year, parts.month, parts.day, hour, minute)
}

export function parseLockRule(value) {
  const raw = String(value || '').toLowerCase().trim()
  if (raw === LOCK_RULE_T_MINUS_60 || raw === 't-60' || raw === 'tminus60' || raw === '60min') {
    return LOCK_RULE_T_MINUS_60
  }
  if (raw === LOCK_RULE_MORNING_ET || raw === 'morning' || raw === '8:30' || raw === '830') {
    return LOCK_RULE_MORNING_ET
  }
  return DEFAULT_LOCK_RULE
}

export function lockDeadlineMs(game, { market, lockRule = DEFAULT_LOCK_RULE } = {}) {
  const start = frozenStartMs(game)
  if (start == null) return { start: null, deadline: null, rule: parseLockRule(lockRule), reason: 'missing_start' }
  const rule = parseLockRule(lockRule)
  if (rule === LOCK_RULE_T_MINUS_60) {
    return { start, deadline: start - PICK_LOCK_LEAD_MS, rule, reason: null }
  }
  const morning = morningLockDeadlineMs(game)
  if (morning == null) {
    return { start, deadline: null, rule, reason: 'missing_morning_lock' }
  }
  if (morning >= start) {
    return { start, deadline: null, rule, reason: 'morning_lock_after_start' }
  }
  void market
  return { start, deadline: morning, rule, reason: null }
}

export function isEligibleLockQuote(row, startMs, market, { deadlineMs = null, maxAgeMs = LOCK_QUOTE_MAX_AGE_MS } = {}) {
  if (isAttemptedClosingOddsBook(row?.book)) return false
  if (!hasPairedPrices(row, market)) return false
  const capture = captureMs(row)
  const quote = quoteMs(row)
  if (capture == null || quote == null) return false
  if (quote > capture) return false
  if (quote >= startMs) return false
  if (capture >= startMs) return false
  if (capture - quote > (maxAgeMs || LINE_SHOP_STALE_AFTER_MS)) return false
  if (deadlineMs != null && capture > deadlineMs) return false
  return true
}

function compareLockQuotes(a, b) {
  const cap = (captureMs(b) || 0) - (captureMs(a) || 0)
  if (cap) return cap
  const q = (quoteMs(b) || 0) - (quoteMs(a) || 0)
  if (q) return q
  return String(a.id || '').localeCompare(String(b.id || ''))
}

function sameCaptureGroup(a, b) {
  const left = captureMs(a)
  const right = captureMs(b)
  return left != null && left === right
}

function gameLineQuoteCandidates(oddsRows, {
  gameId = null,
  market = 'moneyline',
  line = null,
  startMs = null,
  deadlineMs = null,
  requireEligible = false,
} = {}) {
  const key = oddsMarketKey(market)
  const wantedLine = line == null ? null : Number(line)
  return (Array.isArray(oddsRows) ? oddsRows : [])
    .map(normalizeGameLineOddsRow)
    .filter((row) => (gameId == null ? true : String(row.gameId) === String(gameId)))
    .filter((row) => oddsMarketKey(row.market) === key)
    .filter((row) => !isAttemptedClosingOddsBook(row.book))
    .filter((row) => hasPairedPrices(row, market))
    .filter((row) => {
      if (wantedLine == null || !Number.isFinite(wantedLine)) return true
      const rowLineValue = rowLine(row, market)
      return rowLineValue == null || Number(rowLineValue) === wantedLine
    })
    .filter((row) => {
      if (!requireEligible || startMs == null) return true
      return isEligibleLockQuote(row, startMs, market, { deadlineMs })
    })
    .sort(compareLockQuotes)
}

function latestCaptureGroup(candidates) {
  if (!candidates.length) return []
  const latest = candidates[0]
  return candidates.filter((row) => sameCaptureGroup(row, latest))
}

/**
 * One synchronized pair per book at the latest capture, then the consensus
 * book on the home/over side. Both side prices stay on that book.
 */
export function consensusGameLineQuote(oddsRows, {
  gameId = null,
  market = 'moneyline',
  line = null,
  startMs = null,
  deadlineMs = null,
  requireEligible = false,
} = {}) {
  const candidates = gameLineQuoteCandidates(oddsRows, {
    gameId, market, line, startMs, deadlineMs, requireEligible,
  })
  const group = latestCaptureGroup(candidates)
  const canonicalSide = normalizeMarketName(market) === 'totals' ? 'over' : 'home'
  const quotes = group.map((row) => ({
    odds: sidePrice(row, canonicalSide, market),
    book: row.book,
    row,
  })).filter((quote) => Number.isFinite(Number(quote.odds)))
  const consensus = consensusClosingQuote(quotes)
  const chosen = consensus?.row || group[0]
  if (!chosen) return null
  const books = new Set(group.map((row) => row.book).filter(Boolean))
  return {
    ...chosen,
    numBooks: books.size || 1,
    consensusBook: chosen.book || null,
  }
}

function gameLineSideQuotes(group, market, side) {
  return (group || []).map((row) => ({
    odds: sidePrice(row, side, market),
    book: row.book,
    lastUpdate: row.quotedAt || row.ts,
  }))
}

/**
 * Best + median + opposite ladder from Odds rows already loaded for lock.
 * No Odds API. Opposite fields stay null when that side is missing.
 */
export function gameLineEntryLadder(oddsRows, {
  gameId = null,
  market = 'moneyline',
  line = null,
  side,
  capturedAt = null,
} = {}) {
  const wantedSide = String(side || '').toLowerCase().trim()
  if (!wantedSide) return null
  const candidates = gameLineQuoteCandidates(oddsRows, { gameId, market, line })
  const group = latestCaptureGroup(candidates)
  if (!group.length) return null
  const opp = oppositePropPick(wantedSide)
  const capture = captureMs(group[0])
  return entryLadderFromQuotes(
    gameLineSideQuotes(group, market, wantedSide),
    opp ? gameLineSideQuotes(group, market, opp) : [],
    capturedAt || (capture != null ? new Date(capture).toISOString() : null),
  )
}

export function withGameLineEntryLadder(pick, oddsRows) {
  if (!pick || typeof pick !== 'object') return pick
  const market = normalizeMarketName(pick.type || pick.propType || pick.market) === 'totals'
    ? 'totals'
    : (normalizeMarketName(pick.type || pick.propType || pick.market) === 'spreads' ? 'spreads' : 'moneyline')
  const prediction = String(pick.pick || pick.prediction || '').toLowerCase().trim()
  let side = prediction
  if (market === 'moneyline' || market === 'spreads') {
    const home = String(pick.homeTeam || '').toLowerCase().trim()
    const away = String(pick.awayTeam || '').toLowerCase().trim()
    const token = String(pick.pick || pick.prediction || '').trim()
    if (token && home && token.toLowerCase() === home) side = 'home'
    else if (token && away && token.toLowerCase() === away) side = 'away'
  }
  const ladder = gameLineEntryLadder(oddsRows, {
    gameId: pick.gameId || pick.gameIdRef,
    market,
    line: market === 'totals' || market === 'spreads' ? pick.threshold : null,
    side,
    capturedAt: pick.quoteUpdatedAt || null,
  })
  return attachEntryLadder(pick, ladder)
}

export function entryPriceNotesTags(quote, market) {
  const key = normalizeMarketName(market || quote?.market)
  const tags = []
  if (quote?.book) tags.push(`${GAME_LINE_ENTRY_BOOK_NOTES_PREFIX}${String(quote.book).replace(/\s+/g, '_')}`)
  if (key === 'totals') {
    const over = sidePrice(quote, 'over', 'totals')
    const under = sidePrice(quote, 'under', 'totals')
    if (Number.isFinite(over)) tags.push(`${GAME_LINE_PRICE_OVER_NOTES_PREFIX}${over}`)
    if (Number.isFinite(under)) tags.push(`${GAME_LINE_PRICE_UNDER_NOTES_PREFIX}${under}`)
  } else {
    const home = sidePrice(quote, 'home', key)
    const away = sidePrice(quote, 'away', key)
    if (Number.isFinite(home)) tags.push(`${GAME_LINE_PRICE_HOME_NOTES_PREFIX}${home}`)
    if (Number.isFinite(away)) tags.push(`${GAME_LINE_PRICE_AWAY_NOTES_PREFIX}${away}`)
  }
  return tags
}

export function replaceNotesToken(notes, prefix, nextTag) {
  const current = notes == null ? '' : String(notes)
  const escaped = String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const stripped = current
    .replace(new RegExp(`\\s*\\|?\\s*${escaped}[^\\s|]*`, 'g'), '')
    .replace(/^\s*\|\s*/, '')
    .replace(/\s*\|\s*$/, '')
    .replace(/\s*\|\s*\|\s*/g, ' | ')
    .trim()
  const tag = String(nextTag || '').trim()
  if (!tag) return stripped
  if (!stripped) return tag
  if (stripped.includes(tag)) return stripped
  return `${stripped} | ${tag}`
}

export function withEntryPriceNotes(existingNotes, quote, market) {
  let notes = existingNotes == null ? '' : String(existingNotes)
  for (const tag of entryPriceNotesTags(quote, market)) {
    const prefix = tag.slice(0, tag.indexOf(':') + 1)
    notes = replaceNotesToken(notes, prefix, tag)
  }
  return notes
}

export function isCloseCaptureId(id) {
  return String(id || '').startsWith(CLVCLOSE_PREFIX)
}
