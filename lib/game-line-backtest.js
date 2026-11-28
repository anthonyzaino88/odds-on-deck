/**
 * Walk-forward game-line backtest.
 *
 * Replays each game using only rows timestamped at or before that game's
 * pick-lock. Scores frozen model probabilities against the saved no-vig
 * close. Read-only. Zero Odds API credits.
 *
 * See docs/game-line-model-rules.md.
 */

import { clvFromOdds, isAttemptedClosingOddsBook } from './closing-line.js'
import {
  calculateNHLEdges,
  calculateNhlWinProbabilities,
  NHL_MODEL_VERSION,
} from './edge-nfl-nhl.js'
import { calculateGameEdges, MODEL_VERSION as MLB_MODEL_VERSION } from './edge.js'
import {
  CLOSE_MIN_LEAD_MINUTES,
  CLOSE_WINDOW_MINUTES,
  FORBIDDEN_LOOKAHEAD,
  GAME_LINE_MARKETS_IN_SCOPE,
  GAME_LINE_SPORTS_IN_SCOPE,
  LOG_LOSS_CLIP,
  PROB_SUM_TOLERANCE,
  PUBLISH_MIN_AVG_CLV,
  PUBLISH_MIN_BEAT_CLOSE_SHARE,
  PUBLISH_MIN_DEV_FOLDS,
  PUBLISH_MIN_HOLDOUT_FOLDS,
  PUBLISH_MIN_SAMPLE,
  publishBarsStatus,
  sampleSizeStatus,
  splitWalkForwardFolds,
} from './game-line-model-rules.js'
import {
  captureMs,
  consensusGameLineQuote,
  DEFAULT_LOCK_RULE,
  hasPairedPrices,
  isCloseCaptureId,
  isUnitProbability,
  lockDeadlineMs,
  LOCK_RULE_MORNING_ET,
  LOCK_RULE_T_MINUS_60,
  noVigPair,
  normalizeGameLineOddsRow,
  normalizeMarketName,
  oddsMarketKey,
  parseLockRule,
  quoteMs,
  rowLine,
  sidePrice,
  vigImpliedPair,
} from './game-line-quote.js'
import { nhlTotalsHeuristicProbabilities } from './game-line-shadow.js'
import {
  calculateNFLSelection,
  NFL_SELECTION_MODEL_V101,
  NFL_SELECTION_MODEL_VERSION,
  parseTimestamp,
} from './nfl-selection-model.js'
import { unitsFromResult } from './odds-units.js'
import {
  buildNflPregameFeatures,
  frozenStartMs,
  gamesAvailableBeforeLock,
  isAtOrBeforeLock,
  isFinalStatus,
  rebuildTeamSeasonStats,
} from './nfl-pregame-features.js'

export {
  FORBIDDEN_LOOKAHEAD,
  GAME_LINE_MARKETS_IN_SCOPE,
  GAME_LINE_SPORTS_IN_SCOPE,
  NFL_SELECTION_MODEL_VERSION,
  NHL_MODEL_VERSION,
  MLB_MODEL_VERSION,
  PUBLISH_MIN_SAMPLE,
  sampleSizeStatus,
  publishBarsStatus,
  splitWalkForwardFolds,
  DEFAULT_LOCK_RULE,
  LOCK_RULE_MORNING_ET,
  LOCK_RULE_T_MINUS_60,
  noVigPair,
  normalizeGameLineOddsRow,
  parseLockRule,
}

const ET = 'America/New_York'

export function parseBacktestArgs(argv = []) {
  const flags = new Set(argv.filter((arg) => String(arg).startsWith('--')))
  const take = (name) => {
    const i = argv.indexOf(name)
    if (i >= 0 && argv[i + 1] && !String(argv[i + 1]).startsWith('--')) return argv[i + 1]
    return null
  }
  const summary = flags.has('--summary') || flags.has('--dry-run') || !flags.has('--verbose')
  return {
    dryRun: flags.has('--dry-run') || flags.has('--summary') || summary,
    summary,
    verbose: flags.has('--verbose'),
    help: flags.has('--help') || flags.has('-h'),
    sport: (take('--sport') || 'all').toLowerCase(),
    market: (take('--market') || 'all').toLowerCase(),
    model: take('--model') || null,
    lockRule: parseLockRule(take('--lock-rule') || take('--lockRule') || DEFAULT_LOCK_RULE),
  }
}

export function clipLogLossProb(p) {
  if (!isUnitProbability(p)) return null
  const n = Number(p)
  return Math.min(1 - LOG_LOSS_CLIP, Math.max(LOG_LOSS_CLIP, n))
}

export function logLoss(p, y) {
  const prob = clipLogLossProb(p)
  if (prob == null || (y !== 0 && y !== 1)) return null
  return -(y * Math.log(prob) + (1 - y) * Math.log(1 - prob))
}

export function brierScore(p, y) {
  if (!isUnitProbability(p) || (y !== 0 && y !== 1)) return null
  return (Number(p) - y) ** 2
}

function isEligibleCloseQuote(row, startMs, market) {
  const normalized = normalizeGameLineOddsRow(row)
  if (isAttemptedClosingOddsBook(normalized?.book)) return false
  if (!hasPairedPrices(normalized, market)) return false
  if (isCloseCaptureId(normalized?.id)) {
    const capture = captureMs(normalized)
    if (capture != null && capture >= startMs) return false
    const quote = quoteMs(normalized)
    if (quote != null && quote >= startMs) return false
    return true
  }
  const capture = captureMs(normalized)
  const quote = quoteMs(normalized)
  if (capture == null || quote == null) return false
  if (quote > capture) return false
  if (quote >= startMs) return false
  if (capture >= startMs) return false
  const minLead = CLOSE_MIN_LEAD_MINUTES * 60 * 1000
  const window = CLOSE_WINDOW_MINUTES * 60 * 1000
  if (quote < startMs - window || quote > startMs - minLead) return false
  return true
}

function compareCloseQuotes(a, b) {
  const aClose = isCloseCaptureId(a.id) ? 1 : 0
  const bClose = isCloseCaptureId(b.id) ? 1 : 0
  if (bClose !== aClose) return bClose - aClose
  const cap = (captureMs(b) || 0) - (captureMs(a) || 0)
  if (cap) return cap
  const q = (quoteMs(b) || 0) - (quoteMs(a) || 0)
  if (q) return q
  return String(a.id || '').localeCompare(String(b.id || ''))
}

export function pickLockTime(game, oddsRows, {
  market = 'moneyline',
  lockRule = DEFAULT_LOCK_RULE,
} = {}) {
  const clock = lockDeadlineMs(game, { market, lockRule })
  if (clock.start == null) return { lockAt: null, quote: null, reason: clock.reason || 'missing_start' }
  if (clock.deadline == null) {
    return { lockAt: null, quote: null, reason: clock.reason || 'no_lock_quote', start: clock.start }
  }
  const quote = consensusGameLineQuote(oddsRows, {
    gameId: game.id,
    market,
    startMs: clock.start,
    deadlineMs: clock.deadline,
    requireEligible: true,
  })
  if (!quote) {
    return {
      lockAt: null,
      quote: null,
      reason: clock.reason || 'no_lock_quote',
      start: clock.start,
      lockRule: clock.rule,
    }
  }
  // Decision clock is the lock deadline (8:30 AM ET or T-60), not the
  // quote's capture. Overnight finals between a stale quote and lock
  // are knowable at pick time.
  const lockAt = new Date(clock.deadline).toISOString()
  return { lockAt, quote, reason: null, start: clock.start, lockRule: clock.rule }
}

export function selectCloseQuote(closingRows, { game, market = 'moneyline', lockLine = null } = {}) {
  const start = frozenStartMs(game)
  if (start == null) return { quote: null, reason: 'missing_start' }
  const key = oddsMarketKey(market)
  const wantedLine = lockLine == null ? null : Number(lockLine)
  const mapped = (Array.isArray(closingRows) ? closingRows : []).map(normalizeGameLineOddsRow)
  const sameGame = mapped
    .filter((row) => String(row.gameId || row.game_id) === String(game.id))
    .filter((row) => oddsMarketKey(row.market) === key)
    .filter((row) => isEligibleCloseQuote(row, start, market))
    .sort(compareCloseQuotes)

  const sameLine = wantedLine == null || !Number.isFinite(wantedLine) || (key !== 'totals' && key !== 'spreads')
    ? sameGame
    : sameGame.filter((row) => {
      const closeLine = rowLine(row, market)
      return closeLine != null && Number(closeLine) === wantedLine
    })

  if (sameLine.length) {
    const quote = consensusGameLineQuote(sameLine, {
      gameId: game.id,
      market,
      line: wantedLine,
    }) || sameLine[0]
    return { quote, reason: null, lineMoved: false }
  }

  const quote = sameGame[0] || null
  if (!quote) return { quote: null, reason: 'no_close_quote' }
  if ((key === 'totals' || key === 'spreads') && wantedLine != null && Number.isFinite(wantedLine)) {
    const closeLine = rowLine(quote, market)
    if (Number.isFinite(closeLine) && Number(closeLine) !== wantedLine) {
      return { quote, reason: 'line_moved', lineMoved: true }
    }
  }
  return { quote, reason: null, lineMoved: false }
}

export function assertNoLookAhead({ observedAt, dataThrough, lockAt, label = 'input' }) {
  if (!isAtOrBeforeLock(observedAt, lockAt) && observedAt != null && observedAt !== '') {
    return { ok: false, reason: `${label}_after_lock`, code: 'LOOK_AHEAD' }
  }
  if (dataThrough != null && dataThrough !== '' && !isAtOrBeforeLock(dataThrough, lockAt)) {
    return { ok: false, reason: `${label}_data_through_after_lock`, code: 'LOOK_AHEAD' }
  }
  return { ok: true, reason: null, code: null }
}

export function etFoldKey(game) {
  const start = frozenStartMs(game)
  if (start == null) return null
  const sport = String(game.sport || '').toLowerCase()
  const parts = etDateParts(start)
  if (!parts) return null
  if (sport === 'nfl') {
    return `nfl-${nflWeekEndingMondayKey(parts)}`
  }
  return `${sport}-${parts.year}-${parts.month}-${parts.day}`
}

function etDateParts(startMs) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: ET,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(new Date(startMs))
  const get = (type) => parts.find((part) => part.type === type)?.value
  const year = get('year')
  const month = get('month')
  const day = get('day')
  const weekday = get('weekday')
  if (!year || !month || !day || !weekday) return null
  return { year, month, day, weekday }
}

const ET_WEEKDAY_INDEX = Object.freeze({
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
})

/**
 * NFL week is Thursday through Monday. The fold key is the Monday that
 * *ends* that week, so MNF stays with that week's TNF/Sunday and not
 * the next Thursday.
 */
function nflWeekEndingMondayKey(parts) {
  const dow = ET_WEEKDAY_INDEX[parts.weekday]
  if (dow == null) return `${parts.year}-${parts.month}-${parts.day}`
  // Monday stays. Tuesday is a postponed MNF still in that week.
  // Wed–Sun roll forward to the Monday that ends the week.
  const offset = dow === 1 ? 0 : dow === 2 ? -1 : (8 - dow) % 7
  const ending = new Date(Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day) + offset,
  ))
  const y = ending.getUTCFullYear()
  const m = String(ending.getUTCMonth() + 1).padStart(2, '0')
  const d = String(ending.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function gradeResult({ game, market, side, line }) {
  if (!isFinalStatus(game?.status)) return { outcome: null, reason: 'not_final' }
  const home = Number(game.homeScore ?? game.home_score)
  const away = Number(game.awayScore ?? game.away_score)
  if (!Number.isFinite(home) || !Number.isFinite(away)) return { outcome: null, reason: 'missing_score' }
  const key = normalizeMarketName(market)
  if (key === 'moneyline') {
    if (home === away) return { outcome: 'push', y: null, winner: 'push' }
    const homeWin = home > away
    const win = side === 'home' ? homeWin : !homeWin
    return { outcome: win ? 'win' : 'loss', y: win ? 1 : 0, winner: homeWin ? 'home' : 'away' }
  }
  if (key === 'totals') {
    const total = home + away
    const L = Number(line)
    if (!Number.isFinite(L)) return { outcome: null, reason: 'missing_line' }
    if (total === L) return { outcome: 'push', y: null, winner: 'push' }
    const over = total > L
    const win = side === 'over' ? over : !over
    return { outcome: win ? 'win' : 'loss', y: win ? 1 : 0, winner: over ? 'over' : 'under' }
  }
  if (key === 'spreads') {
    const spread = Number(line)
    if (!Number.isFinite(spread)) return { outcome: null, reason: 'missing_line' }
    const margin = home - away
    const homeCover = margin + spread
    if (homeCover === 0) return { outcome: 'push', y: null, winner: 'push' }
    const homeWins = homeCover > 0
    const win = side === 'home' ? homeWins : !homeWins
    return { outcome: win ? 'win' : 'loss', y: win ? 1 : 0, winner: homeWins ? 'home' : 'away' }
  }
  return { outcome: null, reason: 'unknown_market' }
}

function pickBetSide(evaluation) {
  const homeGap = Number(evaluation?.home?.evaluation?.modelVsMarketGap)
  const awayGap = Number(evaluation?.away?.evaluation?.modelVsMarketGap)
  const overGap = Number(evaluation?.over?.evaluation?.modelVsMarketGap)
  const underGap = Number(evaluation?.under?.evaluation?.modelVsMarketGap)
  const sides = [
    { side: 'home', gap: homeGap, row: evaluation?.home },
    { side: 'away', gap: awayGap, row: evaluation?.away },
    { side: 'over', gap: overGap, row: evaluation?.over },
    { side: 'under', gap: underGap, row: evaluation?.under },
  ].filter((row) => Number.isFinite(row.gap) && row.gap > 0 && row.row)
  if (!sides.length) return { side: null, gap: null, row: null, noBet: true }
  sides.sort((a, b) => b.gap - a.gap)
  return { ...sides[0], noBet: false }
}

function modelProbForSide(evaluation, side, { kind = 'shadow' } = {}) {
  if (kind === 'raw') {
    if (side === 'home') return evaluation?.model?.rawPHomeWin ?? evaluation?.home?.raw?.pWin
    if (side === 'away') return evaluation?.model?.rawPAwayWin ?? evaluation?.away?.raw?.pWin
    if (side === 'over') return evaluation?.over?.raw?.pWin
    if (side === 'under') return evaluation?.under?.raw?.pWin
  }
  if (kind === 'blended') {
    if (side === 'home') {
      return evaluation?.home?.blended?.pWin
        ?? evaluation?.model?.blendedPHomeWin
        ?? evaluation?.home?.model?.pWin
    }
    if (side === 'away') {
      return evaluation?.away?.blended?.pWin
        ?? evaluation?.model?.blendedPAwayWin
        ?? evaluation?.away?.model?.pWin
    }
    if (side === 'over') return evaluation?.over?.blended?.pWin ?? evaluation?.over?.model?.pWin
    if (side === 'under') return evaluation?.under?.blended?.pWin ?? evaluation?.under?.model?.pWin
  }
  if (side === 'home') return evaluation?.home?.model?.pWin ?? evaluation?.model?.pHomeWin
  if (side === 'away') return evaluation?.away?.model?.pWin ?? evaluation?.model?.pAwayWin
  if (side === 'over') return evaluation?.over?.model?.pWin ?? evaluation?.model?.pOver
  if (side === 'under') return evaluation?.under?.model?.pWin ?? evaluation?.model?.pUnder
  return null
}

function scoreOneBet({
  game,
  market,
  modelVersion,
  evaluation,
  lockQuote,
  close,
  lockAt,
  featureTag = null,
}) {
  const bet = pickBetSide(evaluation)
  const lockLine = rowLine(lockQuote, market)
  const closeLine = rowLine(close.quote, market)
  const lineMoved = Boolean(close.lineMoved)
  const fold = etFoldKey(game)
  const canonicalSide = market === 'totals' ? 'over' : 'home'
  const oppositeSide = canonicalSide === 'over' ? 'under' : 'away'
  const pShadow = modelProbForSide(evaluation, canonicalSide, { kind: 'shadow' })
  const pBlended = modelProbForSide(evaluation, canonicalSide, { kind: 'blended' })
  const result = gradeResult({
    game,
    market,
    side: bet.side || canonicalSide,
    line: lockLine,
  })
  const canonicalResult = gradeResult({
    game,
    market,
    side: canonicalSide,
    line: lockLine,
  })

  const lockPrice = bet.side ? sidePrice(lockQuote, bet.side, market) : null
  const closePrice = bet.side && close.quote ? sidePrice(close.quote, bet.side, market) : null
  const betOpposite = bet.side === canonicalSide ? oppositeSide : canonicalSide
  const lockOther = bet.side ? sidePrice(lockQuote, betOpposite, market) : null
  const closeOther = bet.side && close.quote ? sidePrice(close.quote, betOpposite, market) : null
  const clv = lockPrice != null && closePrice != null && !lineMoved
    ? clvFromOdds(lockPrice, closePrice)
    : { clvProb: null, beatClose: null }
  const lockNoVig = lockPrice != null && lockOther != null ? noVigPair(lockPrice, lockOther) : null
  const closeNoVigBet = closePrice != null && closeOther != null ? noVigPair(closePrice, closeOther) : null
  const clvNoVig = lockNoVig && closeNoVigBet && !lineMoved
    ? closeNoVigBet.side - lockNoVig.side
    : null

  const canonicalClose = close.quote ? sidePrice(close.quote, canonicalSide, market) : null
  const canonicalCloseOther = close.quote ? sidePrice(close.quote, oppositeSide, market) : null
  const novigClose = canonicalClose != null && canonicalCloseOther != null
    ? noVigPair(canonicalClose, canonicalCloseOther)
    : null
  const vigClose = vigImpliedPair(canonicalClose, canonicalCloseOther)

  const decided = canonicalResult.outcome === 'win' || canonicalResult.outcome === 'loss'
  const y = decided ? canonicalResult.y : null
  const p = isUnitProbability(pShadow) ? Number(pShadow) : null
  const pBlend = isUnitProbability(pBlended) ? Number(pBlended) : null
  const pClose = isUnitProbability(novigClose?.side) ? Number(novigClose.side) : null
  const pCloseVig = isUnitProbability(vigClose?.side) ? Number(vigClose.side) : null
  const units = result.outcome === 'win' || result.outcome === 'loss' || result.outcome === 'push'
    ? unitsFromResult(lockPrice, result.outcome === 'win' ? 'win' : result.outcome)
    : null
  const lineClv = !lineMoved && lockLine != null && closeLine != null && market === 'totals' && bet.side
    ? (bet.side === 'over' ? Number(closeLine) - Number(lockLine) : Number(lockLine) - Number(closeLine))
    : null

  return {
    gameId: game.id,
    sport: String(game.sport || '').toLowerCase(),
    market: normalizeMarketName(market),
    modelVersion,
    fold,
    lockAt,
    betSide: bet.side,
    noBet: bet.noBet,
    edge: bet.gap,
    lockLine,
    closeLine,
    lineMoved,
    lineClv,
    outcome: result.outcome,
    y,
    pModel: p,
    pModelBlended: pBlend,
    pClose: pClose,
    pCloseVig,
    clvProb: lineMoved ? null : clv.clvProb,
    clvProbNoVig: lineMoved ? null : clvNoVig,
    beatClose: lineMoved ? null : clv.beatClose,
    units,
    brierModel: decided ? brierScore(p, y) : null,
    brierModelBlended: decided ? brierScore(pBlend, y) : null,
    brierClose: decided ? brierScore(pClose, y) : null,
    logLossModel: decided ? logLoss(p, y) : null,
    logLossModelBlended: decided ? logLoss(pBlend, y) : null,
    logLossClose: decided ? logLoss(pClose, y) : null,
    skipReason: result.reason && result.outcome == null ? result.reason : null,
    featureTag,
  }
}

function probabilitiesSumOk(evaluation, market) {
  if (market === 'totals') {
    const over = Number(evaluation?.over?.model?.pWin)
    const under = Number(evaluation?.under?.model?.pWin)
    const push = Number(evaluation?.over?.model?.pPush || 0)
    if (![over, under].every(Number.isFinite)) return false
    return Math.abs(over + under + push - 1) <= PROB_SUM_TOLERANCE
  }
  const home = Number(evaluation?.home?.model?.pWin ?? evaluation?.model?.pHomeWin)
  const away = Number(evaluation?.away?.model?.pWin ?? evaluation?.model?.pAwayWin)
  const push = Number(evaluation?.home?.model?.pPush || 0)
  if (![home, away].every(Number.isFinite)) return false
  return Math.abs(home + away + push - 1) <= PROB_SUM_TOLERANCE
}

function teamForGame(game, side) {
  if (side === 'home') return game.home || { id: game.homeId, abbr: game.homeAbbr || game.home_team }
  return game.away || { id: game.awayId, abbr: game.awayAbbr || game.away_team }
}

/**
 * NFL fetch clock at a historical lock. Live Team.statsCapturedAt can be
 * after the pick's lock; using it as-is marks the lock stale_team_data.
 * Clamp to lock (or fall back to lock when the stamp is missing).
 */
export function nflFetchClockAtLock(statsCapturedAt, lockAt) {
  const lockMs = parseTimestamp(lockAt)
  if (lockMs == null) return statsCapturedAt || null
  const lockIso = new Date(lockMs).toISOString()
  const stampMs = parseTimestamp(statsCapturedAt)
  if (stampMs == null || stampMs > lockMs) return lockIso
  return statsCapturedAt
}

function applyRebuiltTeam(game, completed, lockAt) {
  const homeTeam = teamForGame(game, 'home')
  const awayTeam = teamForGame(game, 'away')
  const home = rebuildTeamSeasonStats(completed, homeTeam, {
    lockAt,
    season: game.season,
    sport: game.sport,
  })
  const away = rebuildTeamSeasonStats(completed, awayTeam, {
    lockAt,
    season: game.season,
    sport: game.sport,
  })
  const isNfl = String(game.sport || '').toLowerCase() === 'nfl'
  const homeObject = typeof homeTeam === 'object' ? homeTeam : { abbr: homeTeam }
  const awayObject = typeof awayTeam === 'object' ? awayTeam : { abbr: awayTeam }
  // NFL fetch clock is Team.statsCapturedAt or, in backtest, the lock instant
  // of the rebuild. Do not stamp lastUpdate of the last final as a fetch.
  // A stamp after lock is not a historical fetch — use the lock instead.
  const homeCapturedAt = isNfl
    ? nflFetchClockAtLock(homeObject.statsCapturedAt, lockAt)
    : (home.resultAvailableAt || home.capturedAt)
  const awayCapturedAt = isNfl
    ? nflFetchClockAtLock(awayObject.statsCapturedAt, lockAt)
    : (away.resultAvailableAt || away.capturedAt)
  return {
    ...game,
    home: {
      ...homeObject,
      last10Record: home.last10Record,
      gamesPlayed: home.gamesPlayed,
      avgPointsLast10: home.pointsForPerGame,
      avgPointsAllowedLast10: home.pointsAgainstPerGame,
      statsDataThrough: home.dataThrough,
      statsCapturedAt: homeCapturedAt,
      statsKind: 'season',
      season: game.season || home.season,
    },
    away: {
      ...awayObject,
      last10Record: away.last10Record,
      gamesPlayed: away.gamesPlayed,
      avgPointsLast10: away.pointsForPerGame,
      avgPointsAllowedLast10: away.pointsAgainstPerGame,
      statsDataThrough: away.dataThrough,
      statsCapturedAt: awayCapturedAt,
      statsKind: 'season',
      season: game.season || away.season,
    },
  }
}

function evaluateSportModel({
  game,
  lockQuote,
  market,
  lockAt,
  completedGames,
  injuries,
  modelVersion,
}) {
  const sport = String(game.sport || '').toLowerCase()
  const rebuilt = applyRebuiltTeam(game, completedGames, lockAt)
  if (sport === 'nfl') {
    const version = modelVersion || NFL_SELECTION_MODEL_VERSION
    const selection = calculateNFLSelection(rebuilt, [lockQuote], {
      now: lockAt,
      lockAt,
      modelVersion: version,
      completedGames,
      injuries,
    })
    if (market === 'moneyline') return { evaluation: selection.moneyline, modelVersion: selection.modelVersion, selection }
    if (market === 'totals') return { evaluation: selection.totals, modelVersion: selection.modelVersion, selection }
    if (market === 'spreads') return { evaluation: selection.spreads, modelVersion: selection.modelVersion, selection }
  }
  if (sport === 'nhl') {
    const edges = calculateNHLEdges(rebuilt, [lockQuote], { now: new Date(lockAt) })
    const rawModel = calculateNhlWinProbabilities(rebuilt.home, rebuilt.away)
    const fair = noVigPair(lockQuote.priceHome, lockQuote.priceAway)
    if (market === 'moneyline') {
      const pRaw = rawModel?.ok === true && Number.isFinite(Number(rawModel.homeWin))
        ? Number(rawModel.homeWin)
        : null
      const pBlended = fair && Number.isFinite(Number(edges.edgeMlHome))
        ? fair.side + Number(edges.edgeMlHome)
        : Number(edges.payload?.blendedProb)
      const pHome = isUnitProbability(pRaw) ? pRaw : null
      const pAway = pHome == null ? null : 1 - pHome
      if (pHome == null) {
        return {
          evaluation: null,
          modelVersion: edges.modelRun || NHL_MODEL_VERSION,
          selection: edges,
          skipReason: rawModel?.reason || 'no_model_probability',
        }
      }
      const evaluation = {
        model: {
          pHomeWin: pHome,
          pAwayWin: pAway,
          rawPHomeWin: pHome,
          blendedPHomeWin: isUnitProbability(pBlended) ? pBlended : null,
        },
        home: {
          model: { pWin: pHome, pLoss: pAway, pPush: 0 },
          raw: { pWin: pHome },
          blended: { pWin: isUnitProbability(pBlended) ? pBlended : null },
          evaluation: {
            modelVsMarketGap: pHome != null && fair
              ? pHome - fair.side
              : edges.edgeMlHome,
          },
        },
        away: {
          model: { pWin: pAway, pLoss: pHome, pPush: 0 },
          raw: { pWin: pAway },
          blended: { pWin: isUnitProbability(pBlended) ? 1 - pBlended : null },
          evaluation: {
            modelVsMarketGap: pAway != null && fair
              ? pAway - fair.other
              : edges.edgeMlAway,
          },
        },
      }
      return { evaluation, modelVersion: edges.modelRun || NHL_MODEL_VERSION, selection: edges }
    }
    if (market === 'totals') {
      const line = rowLine(lockQuote, 'totals')
      const heuristic = nhlTotalsHeuristicProbabilities(rebuilt.home, rebuilt.away, line)
      const overFair = noVigPair(
        lockQuote.priceAway ?? lockQuote.priceOver,
        lockQuote.priceHome ?? lockQuote.priceUnder,
      )
      const pOverBlended = overFair && Number.isFinite(Number(edges.edgeTotalO))
        ? overFair.side + Number(edges.edgeTotalO)
        : null
      const pOver = isUnitProbability(heuristic?.pOver) ? heuristic.pOver : null
      const pUnder = pOver == null ? null : 1 - pOver
      if (pOver == null) {
        return {
          evaluation: null,
          modelVersion: edges.modelRun || NHL_MODEL_VERSION,
          selection: edges,
          skipReason: 'missing_totals_estimate',
        }
      }
      const evaluation = {
        over: {
          model: { pWin: pOver, pLoss: pUnder, pPush: heuristic?.pPush || 0 },
          raw: { pWin: pOver },
          blended: { pWin: isUnitProbability(pOverBlended) ? pOverBlended : null },
          evaluation: {
            modelVsMarketGap: pOver != null && overFair
              ? pOver - overFair.side
              : edges.edgeTotalO,
          },
        },
        under: {
          model: { pWin: pUnder, pLoss: pOver, pPush: heuristic?.pPush || 0 },
          raw: { pWin: pUnder },
          blended: { pWin: isUnitProbability(pOverBlended) ? 1 - pOverBlended : null },
          evaluation: {
            modelVsMarketGap: pUnder != null && overFair
              ? pUnder - overFair.other
              : edges.edgeTotalU,
          },
        },
      }
      return { evaluation, modelVersion: edges.modelRun || NHL_MODEL_VERSION, selection: edges }
    }
  }
  if (sport === 'mlb') {
    const edges = calculateGameEdges(rebuilt, [lockQuote])
    const fair = noVigPair(lockQuote.priceHome, lockQuote.priceAway)
    if (market === 'moneyline') {
      const pHome = fair && Number.isFinite(Number(edges.edgeMlHome))
        ? fair.side + Number(edges.edgeMlHome)
        : null
      return {
        evaluation: {
          model: { pHomeWin: pHome, pAwayWin: pHome == null ? null : 1 - pHome },
          home: {
            model: { pWin: pHome, pLoss: pHome == null ? null : 1 - pHome, pPush: 0 },
            evaluation: { modelVsMarketGap: edges.edgeMlHome },
          },
          away: {
            model: { pWin: pHome == null ? null : 1 - pHome, pLoss: pHome, pPush: 0 },
            evaluation: { modelVsMarketGap: edges.edgeMlAway },
          },
        },
        modelVersion: edges.modelRun || MLB_MODEL_VERSION,
        selection: edges,
      }
    }
    if (market === 'totals') {
      const overFair = noVigPair(lockQuote.priceAway ?? lockQuote.priceOver, lockQuote.priceHome ?? lockQuote.priceUnder)
      const pOver = overFair && Number.isFinite(Number(edges.edgeTotalO))
        ? overFair.side + Number(edges.edgeTotalO)
        : null
      return {
        evaluation: {
          over: {
            model: { pWin: pOver, pLoss: pOver == null ? null : 1 - pOver, pPush: 0 },
            evaluation: { modelVsMarketGap: edges.edgeTotalO },
          },
          under: {
            model: { pWin: pOver == null ? null : 1 - pOver, pLoss: pOver, pPush: 0 },
            evaluation: { modelVsMarketGap: edges.edgeTotalU },
          },
        },
        modelVersion: edges.modelRun || MLB_MODEL_VERSION,
        selection: edges,
      }
    }
  }
  return { evaluation: null, modelVersion: null, selection: null, skipReason: 'unsupported_sport_market' }
}

export function summarizeBacktest(rows, {
  sport,
  market,
  modelVersion,
  featureTag = null,
} = {}) {
  const filtered = (Array.isArray(rows) ? rows : []).filter((row) => {
    if (sport && sport !== 'all' && row.sport !== sport) return false
    if (market && market !== 'all' && row.market !== market) return false
    if (modelVersion && row.modelVersion !== modelVersion) return false
    return true
  })
  const foldSplit = splitWalkForwardFolds(filtered.map((row) => row.fold))
  const holdoutSet = new Set(foldSplit.holdout)
  const holdoutRows = filtered.filter((row) => holdoutSet.has(row.fold))
  const clvRows = holdoutRows.filter((row) => Number.isFinite(row.clvProb) && !row.noBet && !row.lineMoved)
  const decidedBets = holdoutRows.filter((row) => !row.noBet && (row.outcome === 'win' || row.outcome === 'loss'))
  const scored = holdoutRows.filter((row) => Number.isFinite(row.brierModel) && Number.isFinite(row.brierClose))
  const unitBets = holdoutRows.filter((row) => !row.noBet && Number.isFinite(row.units))
  const lineClvRows = holdoutRows.filter((row) => Number.isFinite(row.lineClv) && !row.noBet && !row.lineMoved)
  const folds = foldSplit.holdout
  const avg = (list, key) => {
    const nums = list.map((row) => Number(row[key])).filter(Number.isFinite)
    if (!nums.length) return null
    return nums.reduce((sum, n) => sum + n, 0) / nums.length
  }
  const avgClv = avg(clvRows, 'clvProb')
  const avgClvNoVig = avg(clvRows, 'clvProbNoVig')
  const beatCloseShare = clvRows.length
    ? clvRows.filter((row) => row.beatClose).length / clvRows.length
    : null
  const brierModel = avg(scored, 'brierModel')
  const brierModelBlended = avg(scored, 'brierModelBlended')
  const brierClose = avg(scored, 'brierClose')
  const logLossModel = avg(scored, 'logLossModel')
  const logLossModelBlended = avg(scored, 'logLossModelBlended')
  const logLossClose = avg(scored, 'logLossClose')
  const wins = decidedBets.filter((row) => row.outcome === 'win').length
  const losses = decidedBets.filter((row) => row.outcome === 'loss').length
  const clvSample = clvRows.length
  const calibSample = scored.length
  const roiFlat1u = unitBets.length
    ? unitBets.reduce((sum, row) => sum + Number(row.units), 0) / unitBets.length
    : null
  const avgLineClv = avg(lineClvRows, 'lineClv')
  const bars = publishBarsStatus({
    sample: Math.min(clvSample, calibSample),
    holdoutFolds: foldSplit.holdout.length,
    devFolds: foldSplit.development.length,
    avgClv,
    beatCloseShare,
    brierBeatsClose: brierModel != null && brierClose != null && brierModel < brierClose,
    logLossBeatsClose: logLossModel != null && logLossClose != null && logLossModel < logLossClose,
  })

  return {
    sport: sport || 'all',
    market: market || 'all',
    modelVersion: modelVersion || 'all',
    featureTag,
    gamesConsidered: filtered.length,
    n: holdoutRows.length,
    bets: clvRows.length,
    clvSample,
    calibSample,
    noBets: holdoutRows.filter((row) => row.noBet).length,
    lineMoved: holdoutRows.filter((row) => row.lineMoved).length,
    skipped: holdoutRows.filter((row) => row.skipReason).length,
    folds: folds.length,
    foldIds: folds,
    warmupFolds: foldSplit.warmup.length,
    developmentFolds: foldSplit.development.length,
    holdoutFolds: foldSplit.holdout.length,
    warmupFoldIds: foldSplit.warmup,
    developmentFoldIds: foldSplit.development,
    avgClv,
    avgClvVig: avgClv,
    avgClvNoVig,
    avgLineClv,
    roiFlat1u,
    beatCloseShare,
    beatClose: clvRows.filter((row) => row.beatClose).length,
    hitRate: (wins + losses) > 0 ? wins / (wins + losses) : null,
    wins,
    losses,
    pushes: holdoutRows.filter((row) => row.outcome === 'push').length,
    brierModel,
    brierModelBlended,
    brierClose,
    logLossModel,
    logLossModelBlended,
    logLossClose,
    brierBeatsClose: brierModel != null && brierClose != null && brierModel < brierClose,
    logLossBeatsClose: logLossModel != null && logLossClose != null && logLossModel < logLossClose,
    sample: sampleSizeStatus(Math.min(clvSample, calibSample)),
    publish: bars,
    minSample: PUBLISH_MIN_SAMPLE,
    minHoldoutFolds: PUBLISH_MIN_HOLDOUT_FOLDS,
    minDevFolds: PUBLISH_MIN_DEV_FOLDS,
    minAvgClv: PUBLISH_MIN_AVG_CLV,
    minBeatCloseShare: PUBLISH_MIN_BEAT_CLOSE_SHARE,
  }
}

export function walkForwardBacktest(dataset = {}, options = {}) {
  const games = Array.isArray(dataset.games) ? [...dataset.games] : []
  const odds = (dataset.odds || []).map(normalizeGameLineOddsRow)
  const closingOdds = (dataset.closingOdds || dataset.closing || []).map(normalizeGameLineOddsRow)
  const injuries = dataset.injuries || []
  const sports = options.sport && options.sport !== 'all' ? [options.sport] : GAME_LINE_SPORTS_IN_SCOPE
  const markets = options.market && options.market !== 'all'
    ? [options.market]
    : GAME_LINE_MARKETS_IN_SCOPE
  const modelVersion = options.model || null
  const lockRule = parseLockRule(options.lockRule || DEFAULT_LOCK_RULE)

  const ordered = games
    .filter((game) => sports.includes(String(game.sport || '').toLowerCase()))
    .sort((a, b) => (frozenStartMs(a) || 0) - (frozenStartMs(b) || 0))

  const rows = []
  const skips = []
  const lookAheadRejected = []

  for (const game of ordered) {
    for (const market of markets) {
      if (String(game.sport || '').toLowerCase() !== 'nfl' && market === 'spreads') continue
      const lock = pickLockTime(game, odds, { market, lockRule })
      if (!lock.lockAt) {
        skips.push({ gameId: game.id, market, reason: lock.reason || 'no_lock_quote' })
        continue
      }
      const completed = []
      for (const prior of gamesAvailableBeforeLock(games, lock.lockAt)) {
        if (prior.id === game.id) continue
        const check = assertNoLookAhead({
          observedAt: prior.resultAvailableAt || prior.lastUpdate || prior.archivedAt,
          dataThrough: prior.date,
          lockAt: lock.lockAt,
          label: 'prior_final',
        })
        if (!check.ok) {
          lookAheadRejected.push({ gameId: game.id, priorId: prior.id, ...check })
          continue
        }
        completed.push(prior)
      }

      const closeSource = [
        ...closingOdds,
        ...odds.filter((row) => isCloseCaptureId(row.id)),
      ]
      const close = selectCloseQuote(closeSource, {
        game,
        market,
        lockLine: rowLine(lock.quote, market),
      })

      const predicted = evaluateSportModel({
        game,
        lockQuote: lock.quote,
        market,
        lockAt: lock.lockAt,
        completedGames: completed,
        injuries: injuries.filter((row) => isAtOrBeforeLock(row.fetchedAt || row.observedAt, lock.lockAt)),
        modelVersion: modelVersion
          || (String(game.sport || '').toLowerCase() === 'nfl' ? NFL_SELECTION_MODEL_VERSION : null),
      })
      if (!predicted.evaluation) {
        skips.push({ gameId: game.id, market, reason: predicted.skipReason || 'no_model' })
        continue
      }
      if (!probabilitiesSumOk(predicted.evaluation, market)
        && String(game.sport || '').toLowerCase() === 'nfl') {
        skips.push({ gameId: game.id, market, reason: 'probability_sum' })
        continue
      }

      const scored = scoreOneBet({
        game,
        market,
        modelVersion: predicted.modelVersion,
        evaluation: predicted.evaluation,
        lockQuote: lock.quote,
        close,
        lockAt: lock.lockAt,
        featureTag: predicted.selection?.inputSnapshot?.regularSeasonFinals
          ? 'regular-season-finals'
          : null,
      })
      rows.push(scored)
    }
  }

  const byKey = new Map()
  for (const row of rows) {
    const nflFeature = String(row.sport) === 'nfl'
      ? (row.featureTag || 'pre-regular-season-filter')
      : ''
    const key = nflFeature
      ? `${row.sport}|${row.market}|${row.modelVersion}|${nflFeature}`
      : `${row.sport}|${row.market}|${row.modelVersion}`
    if (!byKey.has(key)) byKey.set(key, [])
    byKey.get(key).push(row)
  }
  const summaries = [...byKey.entries()].map(([key, list]) => {
    const [sport, market, version, featureTag] = key.split('|')
    return summarizeBacktest(list, {
      sport,
      market,
      modelVersion: version,
      featureTag: featureTag || null,
    })
  })

  return {
    rows,
    skips,
    lookAheadRejected,
    summaries,
    inventory: {
      games: ordered.length,
      odds: odds.length,
      closingOdds: closingOdds.length,
      injuries: injuries.length,
      scored: rows.length,
      skipped: skips.length,
      lookAheadRejected: lookAheadRejected.length,
    },
    nhlNotes: NHL_BACKTEST_NOTES,
    previousNflVersion: NFL_SELECTION_MODEL_V101,
    lockRule,
  }
}

export const NHL_BACKTEST_NOTES = Object.freeze([
  'NHL moneyline skip guards still null totals on the production EdgeSnapshot (documented since PR #59). This harness scores the raw model probability and the NHL totals logistic heuristic the shadow picks use, and also prints the blended ±5%-capped edge as pModelBlended.',
  'NHL totals over-bias calibration is not fitted here — flag only.',
  'The harness rebuilds NHL W-L and GF/GA from pre-lock finals. Using the live Team row on an old game would look ahead; that is not done here.',
  'Default lock is 8:30 AM ET (production record-game-lines). Pass --lock-rule t-minus-60 for latest quote ≥ 60 minutes before start.',
])

export function formatBacktestReport(result, { verbose = false } = {}) {
  const lines = []
  lines.push('GAME-LINE WALK-FORWARD (read-only, 0 Odds API credits)')
  lines.push(`lockRule=${result.lockRule || DEFAULT_LOCK_RULE} games=${result.inventory.games} odds=${result.inventory.odds} closes=${result.inventory.closingOdds} scored=${result.inventory.scored} skipped=${result.inventory.skipped} lookAheadRejected=${result.inventory.lookAheadRejected || 0}`)
  if (!result.summaries.length) {
    lines.push('SAMPLE_EMPTY: no scored games. Need lock quote + close + final for each market.')
  }
  for (const summary of result.summaries) {
    const sample = summary.sample
    lines.push('')
    const feature = summary.featureTag ? ` ${summary.featureTag}` : ''
    lines.push(`${summary.sport.toUpperCase()} ${summary.market} ${summary.modelVersion}${feature}`)
    lines.push(`  ${sample.label}`)
    if (!sample.ok) {
      lines.push(`  ${sample.code}`)
    }
    lines.push(`  n=${summary.n ?? summary.gamesConsidered} clvBets=${summary.clvSample} calibGames=${summary.calibSample} noBets=${summary.noBets} holdoutFolds=${summary.holdoutFolds ?? summary.folds} devFolds=${summary.developmentFolds ?? 0} warmupFolds=${summary.warmupFolds ?? 0} lineMoved=${summary.lineMoved}`)
    lines.push(`  winRate=${fmtPct(summary.hitRate)} flat1uROI=${fmtPct(summary.roiFlat1u)}`)
    lines.push(`  avgCLV=${fmtPp(summary.avgClv)} priceCLV vig=${fmtPp(summary.avgClvVig ?? summary.avgClv)} novig=${fmtPp(summary.avgClvNoVig)} beatClose=${fmtPct(summary.beatCloseShare)}`)
    if (summary.market === 'totals' || summary.avgLineClv != null) {
      lines.push(`  lineCLV=${fmtNum(summary.avgLineClv)} (close − lock, signed toward the pick)`)
    }
    lines.push(`  Brier shadow=${fmtNum(summary.brierModel)} blended=${fmtNum(summary.brierModelBlended)} closeNoVig=${fmtNum(summary.brierClose)} beatsClose=${summary.brierBeatsClose}`)
    lines.push(`  logLoss shadow=${fmtNum(summary.logLossModel)} blended=${fmtNum(summary.logLossModelBlended)} closeNoVig=${fmtNum(summary.logLossClose)} beatsClose=${summary.logLossBeatsClose}`)
    lines.push(`  publishEligible=${summary.publish.eligibleForPublic} (sample-size caveats: holdout n<${summary.minSample} cannot separate +1pp CLV from noise)`)
    if (summary.publish.reasons.length) {
      lines.push(`  blocked: ${summary.publish.reasons.join('; ')}`)
    }
  }
  if (result.nhlNotes?.length) {
    lines.push('')
    lines.push('NHL flags (model unchanged):')
    for (const note of result.nhlNotes) lines.push(`  - ${note}`)
  }
  if (verbose) {
    lines.push('')
    lines.push('per-game:')
    for (const row of result.rows) {
      lines.push(`  ${row.sport} ${row.market} ${row.gameId} lock=${row.lockAt} side=${row.betSide || 'none'} out=${row.outcome || 'n/a'} clv=${fmtPp(row.clvProb)}`)
    }
  }
  return lines.join('\n')
}

function fmtPp(value) {
  if (value == null || !Number.isFinite(Number(value))) return 'n/a'
  const n = Number(value) * 100
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}pp`
}

function fmtPct(value) {
  if (value == null || !Number.isFinite(Number(value))) return 'n/a'
  return `${(Number(value) * 100).toFixed(1)}%`
}

function fmtNum(value) {
  if (value == null || !Number.isFinite(Number(value))) return 'n/a'
  return Number(value).toFixed(4)
}

export function featuresAtLock(game, dataset, lockAt) {
  return buildNflPregameFeatures({
    game,
    completedGames: dataset.games || [],
    injuries: dataset.injuries || [],
    lockAt,
  })
}
