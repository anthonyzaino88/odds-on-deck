/**
 * Sides & totals — public moneyline and game over/under pile.
 * Separate from the props Published / Pile B track. Never pad.
 *
 * Live list: PUBLISHED_GAME_LINE_SPORTS (NFL today), upcoming / not-final,
 * edge >= GAME_LINE_MIN_EDGE. MLB is tracked but unpublished until the
 * game-line model is reworked. NFL and NHL lock-time moneyline / total
 * rows are recorded privately (shadow notes, no 5% floor) and stay off
 * this public section until a walk-forward pass beats the close.
 *
 * Tracked rows land in PropValidation with source=game_line and
 * propType moneyline|total so Published ROI filters can exclude them.
 */

import { nflGameLineMeetsPublicGates } from './nfl-selection-model.js'
import {
  canGradeFromGame,
  isHoldTimeout,
  pickRecordedAfterGameFinished,
  shouldVoidFromGame,
} from './game-grade-eligibility.js'
import { isDeadStatus } from './game-status.js'
import { parseRecordInstant } from './published-picks.js'

export const GAME_LINE_MIN_EDGE = 0.05
export const GAME_LINE_SPORTS = Object.freeze(['mlb', 'nfl', 'nhl'])
// Public board kill switch. NFL is unchanged. NHL records privately;
// MLB stays unpublished (no new rows) so already-recorded MLB still grades.
export const PUBLISHED_GAME_LINE_SPORTS = Object.freeze(['nfl'])
export const RECORDED_GAME_LINE_SPORTS = Object.freeze(['nfl', 'nhl'])
// Public sides & totals ROI card. NHL game lines stay off this track.
export const SIDES_TOTALS_TRACK_SPORTS = Object.freeze(['mlb', 'nfl'])
export const GAME_LINE_TYPES = Object.freeze(['moneyline', 'total'])
export const GAME_LINE_SOURCE = 'game_line'
export const SIDES_TOTALS_COHORT_TAG = 'cohort:sides_totals'
export const GAME_LINE_CAP = 8
export const GAME_LINE_SKIP_REASONS = Object.freeze({
  UNPUBLISHED: 'unpublished',
  NO_ACTIVE_GAMES: 'no_active_games',
  NO_EDGE_SNAPSHOT: 'no_edge_snapshot',
  NO_ODDS: 'no_odds',
  LEGACY_MODEL: 'legacy_model',
  BELOW_THRESHOLD: 'below_threshold',
  LOCK_TIME: 'lock_time',
  PUBLIC_INELIGIBLE: 'public_ineligible',
  MODEL_MARKET_GAP: 'model_market_gap',
  QUOTE_MISMATCH: 'quote_mismatch',
  PERSIST_SKIPPED: 'persist_skipped',
  NO_MODEL_PROBABILITY: 'no_model_probability',
  NO_POSITIVE_EDGE: 'no_positive_edge',
  MISSING_TOTALS_ESTIMATE: 'missing_totals_estimate',
})

const GAME_LINE_TYPE_ALIASES = Object.freeze({
  moneyline: 'moneyline',
  ml: 'moneyline',
  h2h: 'moneyline',
  total: 'total',
  totals: 'total',
})

const ENDED_OR_LIVE = new Set([
  'final',
  'completed',
  'postponed',
  'cancelled',
  'canceled',
  'suspended',
  'not_needed',
  'in_progress',
  'in-progress',
  'in progress',
  'live',
  'halftime',
])

const UPCOMING_STATUSES = new Set([
  'scheduled',
  'pre-game',
  'pre_game',
  'pregame',
  'warmup',
])

function normalizeSport(sport) {
  return String(sport || '').toLowerCase().trim()
}

export function isPublishedGameLineSport(sport) {
  return PUBLISHED_GAME_LINE_SPORTS.includes(normalizeSport(sport))
}

export function isRecordedGameLineSport(sport) {
  return RECORDED_GAME_LINE_SPORTS.includes(normalizeSport(sport))
}

export function unpublishedGameLineSports() {
  return GAME_LINE_SPORTS.filter((sport) => !isRecordedGameLineSport(sport))
}

export function emptyGameLineRecorderSummary(sport) {
  return {
    sport: normalizeSport(sport),
    activeGames: 0,
    edgesRead: 0,
    picks: 0,
    recorded: 0,
    unpublished: false,
    skips: {},
    skipDetails: [],
  }
}

export function bumpGameLineSkip(summary, reason, count = 1, detail = null) {
  if (!summary || !reason) return summary
  const n = Number(count)
  if (!Number.isFinite(n) || n <= 0) return summary
  const skips = summary.skips && typeof summary.skips === 'object' ? summary.skips : {}
  summary.skips = skips
  skips[reason] = (Number(skips[reason]) || 0) + n
  if (detail && typeof detail === 'object') {
    const details = Array.isArray(summary.skipDetails) ? summary.skipDetails : []
    summary.skipDetails = details
    details.push({ reason, ...detail })
  }
  return summary
}

export function formatGameLineRecorderSection(summary) {
  const sport = String(summary?.sport || 'unknown').toUpperCase()
  const games = Number(summary?.activeGames) || 0
  const edges = Number(summary?.edgesRead) || 0
  const recorded = Number(summary?.recorded) || 0
  const gameLabel = games === 1 ? '1 active game' : `${games} active games`
  const edgeLabel = edges === 1 ? '1 edge read' : `${edges} edges read`
  const pickLabel = recorded === 1 ? '1 pick recorded' : `${recorded} picks recorded`
  const lines = [`${sport}`]
  if (summary?.unpublished) {
    lines.push('  skipped (unpublished) — not recorded')
  }
  lines.push(`  ${gameLabel}, ${edgeLabel}, ${pickLabel}`)
  const skips = summary?.skips && typeof summary.skips === 'object' ? summary.skips : {}
  const skipParts = Object.entries(skips)
    .filter(([, value]) => Number(value) > 0)
    .map(([reason, value]) => `${reason}=${value}`)
  lines.push(skipParts.length > 0 ? `  skips: ${skipParts.join(', ')}` : '  skips: none')
  const details = Array.isArray(summary?.skipDetails) ? summary.skipDetails : []
  for (const detail of details) {
    const gameId = detail.gameId || 'unknown'
    const market = detail.market || 'line'
    const model = detail.modelVersion ? ` ${detail.modelVersion}` : ''
    lines.push(`  skip ${gameId} ${market} ${detail.reason}${model}`)
  }
  return lines.join('\n')
}

function eligibilityFlag(value) {
  if (!value || typeof value !== 'object') return undefined
  if (!Object.prototype.hasOwnProperty.call(value, 'eligibleForPublic')) return undefined
  return value.eligibleForPublic
}

/**
 * Defense in depth: if eligibleForPublic is present on the row (or nested
 * eligibility), it must be true. Missing field is allowed so MLB historical
 * rows still grade; the sport kill switch keeps them off public surfaces.
 */
export function publicEligibilityAllows(record) {
  if (!record || typeof record !== 'object') return false
  const flags = [
    eligibilityFlag(record),
    eligibilityFlag(record.eligibility),
    eligibilityFlag(record.payload?.eligibility),
  ].filter((value) => value !== undefined)
  if (flags.length === 0) return true
  return flags.every((value) => value === true)
}

const SETTLED_GAME_LINE_RESULTS = new Set([
  'correct', 'win', 'won', 'hit',
  'incorrect', 'loss', 'lost', 'lose',
  'push', 'pushed', 'void', 'voided',
])

const SETTLED_GAME_LINE_STATUSES = new Set([
  'completed',
  'manual_closed',
])

/**
 * Persist plan for a PropValidation game_line row.
 * Never re-create, overwrite, or un-void a void/voided or graded row.
 * Pending (ungraded) rows may update. Missing row → insert.
 */
export function gameLineValidationWritePlan(existing) {
  if (!existing) return 'insert'
  const result = String(existing.result || existing.outcome || '').toLowerCase().trim()
  const status = String(existing.status || '').toLowerCase().trim()
  if (SETTLED_GAME_LINE_RESULTS.has(result)) return 'skip'
  if (SETTLED_GAME_LINE_STATUSES.has(status)) return 'skip'
  return 'update'
}

export function gameLineMarketType(record) {
  const raw = String(record?.type || record?.propType || '').toLowerCase().trim()
  return GAME_LINE_TYPE_ALIASES[raw] || null
}

function normalizeType(record) {
  return gameLineMarketType(record)
}

/**
 * True for moneyline / game-total rows (and the tagged game_line source).
 * Used so Published / Pile B never absorbs this pile.
 */
export function isGameLineRecord(record) {
  if (!record || typeof record !== 'object') return false
  if (String(record.source || '').toLowerCase().trim() === GAME_LINE_SOURCE) return true
  if (String(record.notes || '').includes(SIDES_TOTALS_COHORT_TAG)) return true
  return normalizeType(record) != null
}

export function gameLineKickoff(record) {
  if (!record || typeof record !== 'object') return null
  const raw = record.gameTime ?? record.date ?? record.gameDate ?? record.kickoff
  return parseRecordInstant(raw)
}

export function isUpcomingGameLine(record, now = new Date()) {
  if (!record || typeof record !== 'object') return false
  const status = String(record.status || record.gameStatus || '').toLowerCase().trim()
  if (isDeadStatus(status) || ENDED_OR_LIVE.has(status)) return false
  const kickoff = gameLineKickoff(record)
  const instant = parseRecordInstant(now)
  if (!kickoff || !instant) return false
  if (kickoff.getTime() <= instant.getTime()) return false
  if (UPCOMING_STATUSES.has(status)) return true
  return true
}

/**
 * Live public-section gate. Positive edge uses the generatePicksFromSupabase
 * floor (GAME_LINE_MIN_EDGE). Does not use the props QS / odds-band bar.
 */
export function isPublicGameLine(record, now = new Date()) {
  if (!record || typeof record !== 'object') return false
  if (normalizeType(record) == null) return false
  if (!isPublishedGameLineSport(record.sport)) return false
  if (!publicEligibilityAllows(record)) return false
  if (normalizeSport(record.sport) === 'nfl' && !isApprovedNflGameLine(record)) return false
  const edge = Number(record.modelVsMarketGap ?? record.edge)
  if (!Number.isFinite(edge) || edge < GAME_LINE_MIN_EDGE) return false
  return isUpcomingGameLine(record, now)
}

/**
 * Legacy persist gate (5% + public NFL gates). record:game-lines now
 * uses the private shadow builder instead. Kept so public helpers and
 * tests still describe the old floor.
 */
export function isRecordableGameLine(record, now = new Date()) {
  if (!record || typeof record !== 'object') return false
  if (normalizeType(record) == null) return false
  if (!isRecordedGameLineSport(record.sport)) return false
  if (isPublishedGameLineSport(record.sport)) return isPublicGameLine(record, now)
  const edge = Number(record.modelVsMarketGap ?? record.edge)
  if (!Number.isFinite(edge) || edge < GAME_LINE_MIN_EDGE) return false
  return isUpcomingGameLine(record, now)
}

/**
 * Same gates as nflGameLineSnapshotIsPublic: current model allowlist
 * plus payload (or mapped-row) eligibility. MLB does not use this.
 */
export function isApprovedNflGameLine(record) {
  if (!record || typeof record !== 'object') return false
  if (normalizeSport(record.sport) !== 'nfl') return false
  return nflGameLineMeetsPublicGates(record)
}

/**
 * Pure helper: ML and game totals only, ranked by edge, capped.
 * Empty is honest — never pads.
 */
export function selectGameLines(records, now = new Date(), cap = GAME_LINE_CAP) {
  const ranked = (Array.isArray(records) ? records : [])
    .filter((record) => isPublicGameLine(record, now))
    .sort((a, b) => (Number(b.edge) || 0) - (Number(a.edge) || 0))
  const limit = Number.isFinite(cap) && cap > 0 ? cap : GAME_LINE_CAP
  return ranked.slice(0, limit)
}

/**
 * Plain-English why from the stored edge. Does not invent extra stats.
 */
export function gameLineEdgeWhy(line) {
  const gap = Number(line?.modelVsMarketGap ?? line?.edge)
  if (!Number.isFinite(gap) || gap <= 0) return null
  if (line?.edgeIsDisplayCap) {
    return `Model-versus-market gap exceeds the displayed ${(Math.abs(Number(line.edge) * 100)).toFixed(1)}% cap`
  }
  return `Model sees ${(gap * 100).toFixed(1)}% more than the price implies`
}

/**
 * generateQuickInsight sometimes falls back to "X% edge vs market".
 * That is not matchup context — we already show the edge sentence.
 */
export function isMatchupInsight(text) {
  const value = String(text || '').trim()
  if (!value) return false
  if (/edge vs market$/i.test(value)) return false
  return true
}

/**
 * Attach the edge why (always, when edge is real) plus an optional
 * matchup line from generateQuickInsight when that function has real fields.
 */
export function decorateGameLine(line, game, insightFn) {
  if (!line || typeof line !== 'object') return line
  const why = gameLineEdgeWhy(line)
  let matchupInsight = null
  if (typeof insightFn === 'function' && game) {
    try {
      const insight = insightFn(line, game)
      if (isMatchupInsight(insight)) matchupInsight = insight
    } catch {
      matchupInsight = null
    }
  }
  return { ...line, why, matchupInsight }
}

export function decorateGameLines(lines, gamesMap = {}, insightFn) {
  return (Array.isArray(lines) ? lines : []).map((line) =>
    decorateGameLine(line, gamesMap[line.gameId], insightFn),
  )
}

/**
 * Split a game-line list into moneyline vs totals. Props never appear.
 */
export function partitionGameLines(records) {
  const moneylines = []
  const totals = []
  for (const record of Array.isArray(records) ? records : []) {
    const type = normalizeType(record)
    if (type === 'moneyline') moneylines.push(record)
    else if (type === 'total') totals.push(record)
  }
  return { moneylines, totals }
}

export function gameLinePropId(line) {
  const gameId = line?.gameId || line?.gameIdRef || 'unknown'
  const type = normalizeType(line) || 'line'
  const pick = String(line?.pick || line?.prediction || 'side').replace(/\s+/g, '-')
  const threshold = line?.threshold == null || line?.threshold === '' ? 'ml' : String(line.threshold)
  return `gl-${gameId}-${type}-${pick}-${threshold}`
}

export function gameLineLabel(line) {
  const type = normalizeType(line)
  if (type === 'total') {
    const away = line.awayTeam || ''
    const home = line.homeTeam || ''
    if (away && home) return `${away} @ ${home}`
    return line.team || line.playerName || 'Total'
  }
  return line.pick || line.team || line.playerName || 'ML'
}

export function gameLineDetail(line) {
  const type = normalizeType(line)
  if (type === 'moneyline') return `${line.pick || line.team || ''} ML`.trim()
  if (type === 'total') {
    const side = String(line.pick || line.prediction || '').toUpperCase()
    const lineNum = line.threshold == null ? '' : String(line.threshold)
    return `${side} ${lineNum}`.trim()
  }
  return line.reasoning || ''
}

/**
 * Grade a stored or live game line from final scores. No odds API.
 * @returns {{ result: 'correct'|'incorrect'|'push', actualValue: number }|null}
 */
export function gradeGameLineFromScores(record, game) {
  if (!record || !game) return null
  const homeScore = Number(game.homeScore)
  const awayScore = Number(game.awayScore)
  if (!Number.isFinite(homeScore) || !Number.isFinite(awayScore)) return null

  const type = normalizeType(record)
  if (type === 'total') {
    const actual = homeScore + awayScore
    const line = Number(record.threshold)
    const side = String(record.prediction || record.pick || '').toLowerCase()
    if (!Number.isFinite(line)) return null
    if (actual === line) return { result: 'push', actualValue: actual }
    if (side === 'over') return { result: actual > line ? 'correct' : 'incorrect', actualValue: actual }
    if (side === 'under') return { result: actual < line ? 'correct' : 'incorrect', actualValue: actual }
    return null
  }

  if (type === 'moneyline') {
    if (homeScore === awayScore) return { result: 'push', actualValue: homeScore }
    const pick = String(record.prediction || record.pick || '').toUpperCase()
    const homeAbbr = String(game.home?.abbr || record.homeTeam || '').toUpperCase()
    const awayAbbr = String(game.away?.abbr || record.awayTeam || '').toUpperCase()
    if (!pick) return null
    const homeWon = homeScore > awayScore
    if (pick === homeAbbr) return { result: homeWon ? 'correct' : 'incorrect', actualValue: homeScore }
    if (pick === awayAbbr) return { result: homeWon ? 'incorrect' : 'correct', actualValue: awayScore }
    return null
  }

  return null
}

export function isFinalGameStatus(status) {
  const s = String(status || '').toLowerCase().trim()
  return s === 'final' || s === 'completed' || s === 'f' || s === 'closed' || s === 'status_final'
}

/**
 * Game lines grade only from a real final score.
 * Postponed / cancelled / suspended / unplayed 0-0 MLB placeholders
 * (if-necessary postseason games) must not settle as a 0-0 push.
 */
export function shouldGradeGameLine(game) {
  return canGradeFromGame(game)
}

/**
 * Settlement plan for a pending game_line row.
 * Cancelled → void. Real final → grade.
 * Postponed / suspended older than HOLD_TIMEOUT_DAYS → needs_review
 * (same exit as player props). Else skip (leave pending).
 */
export function planGameLineSettlement(game, { now = new Date(), recordedAt } = {}) {
  if (shouldVoidFromGame(game)) return { action: 'void' }
  if (pickRecordedAfterGameFinished({ timestamp: recordedAt }, game)) {
    return { action: 'needs_review', reason: 'recorded_after_final' }
  }
  if (shouldGradeGameLine(game)) return { action: 'grade' }
  if (isHoldTimeout(game, now)) {
    return { action: 'needs_review', reason: 'hold_timeout' }
  }
  return { action: 'skip' }
}
