import {
  PRE_LADDER_LABEL,
  closeCapturedAfterStart,
  entryLadderFromQuotes,
  formatProbPoints,
  hasEntryLadder,
  lineShoppingValue,
  marketMovementClv,
  missingEntryBook,
  noVigProbability,
} from '../../lib/clv-metrics.js'
import {
  clvFromOdds,
  closeLineMoved,
  matchClosingQuote,
  matchClosingQuoteOrNearest,
  summarizePublishedClv,
} from '../../lib/closing-line.js'
import { impliedProbabilityFromOdds } from '../../lib/odds-units.js'

describe('multiplicative de-vig', () => {
  test('fair probability is q_side / (q_side + q_opp)', () => {
    const side = impliedProbabilityFromOdds(-110)
    const opp = impliedProbabilityFromOdds(-110)
    expect(noVigProbability(-110, -110)).toBeCloseTo(side / (side + opp), 10)
    expect(noVigProbability(-110, -110)).toBeCloseTo(0.5, 8)
  })

  test('plus-money vs minus-money removes the vig', () => {
    const fair = noVigProbability(110, -130)
    const qSide = impliedProbabilityFromOdds(110)
    const qOpp = impliedProbabilityFromOdds(-130)
    expect(fair).toBeCloseTo(qSide / (qSide + qOpp), 10)
    expect(fair).toBeLessThan(qSide)
    expect(fair).toBeLessThan(0.5)
    expect(fair + noVigProbability(-130, 110)).toBeCloseTo(1, 10)
  })

  test('returns null when either side is missing', () => {
    expect(noVigProbability(-110, null)).toBeNull()
    expect(noVigProbability(null, -110)).toBeNull()
    expect(noVigProbability('n/a', -110)).toBeNull()
  })
})

describe('movement vs shopping split', () => {
  test('shopping is best vs median; movement is no-vig median vs no-vig close', () => {
    const shop = lineShoppingValue(-105, -115)
    expect(shop.shopProb).toBeCloseTo(
      impliedProbabilityFromOdds(-115) - impliedProbabilityFromOdds(-105),
      8,
    )
    expect(shop.shopProb).toBeGreaterThan(0)

    const movement = marketMovementClv(-115, -105, -120, -102)
    const entry = noVigProbability(-115, -105)
    const close = noVigProbability(-120, -102)
    expect(movement.clvProb).toBeCloseTo(close - entry, 8)
    expect(movement.clvProb).not.toBeCloseTo(shop.shopProb, 4)
    expect(movement.clvProb).not.toBeCloseTo(clvFromOdds(-105, -120).clvProb, 4)
  })

  test('does not impute a pre-ladder row', () => {
    expect(hasEntryLadder({ odds: -110, closeOdds: -120, probability: 0.52 })).toBe(false)
    expect(formatProbPoints(null)).toBe(PRE_LADDER_LABEL)
    const summary = summarizePublishedClv([{
      odds: -105,
      closeOdds: -120,
      threshold: 0.5,
      closeLine: 0.5,
      probability: 0.55,
    }])
    expect(summary.preLadder).toBe(1)
    expect(summary.movementAvgClvProb).toBeNull()
    expect(summary.shoppingAvgProb).toBeNull()
    expect(summary.avgClvProb).toBeCloseTo(clvFromOdds(-105, -120).clvProb, 8)
  })
})

describe('line-moved handling', () => {
  test('keeps line-moved rows with count and result instead of dropping them', () => {
    const summary = summarizePublishedClv([
      {
        odds: 150, closeOdds: 130, threshold: 0.5, closeLine: 0.5, result: 'correct',
      },
      {
        odds: 140,
        closeOdds: 160,
        threshold: 1.5,
        closeLine: 2.5,
        closeMatchKind: 'nearest_line',
        result: 'incorrect',
      },
      {
        odds: -110,
        closeOdds: -105,
        threshold: 0.5,
        closeLine: 1.5,
        result: 'push',
      },
    ])
    expect(summary.lineMoved).toBe(2)
    expect(summary.sameLine).toBe(1)
    expect(summary.lineMovedResults).toEqual({
      correct: 0,
      incorrect: 1,
      push: 1,
      other: 0,
    })
    expect(closeLineMoved({
      threshold: 1.5,
      closeLine: 1.5,
      closeMatchKind: 'nearest_line',
    })).toBe(true)
    expect(summary.withoutClose).toBe(0)
  })

  test('nearest-line matcher stamps a moved line instead of returning null', () => {
    const quotes = [
      { playerName: 'Cam Smith', market: 'batter_hits', pick: 'over', threshold: 0.5, odds: -115, book: 'FanDuel' },
      { playerName: 'Cam Smith', market: 'batter_hits', pick: 'under', threshold: 0.5, odds: -105, book: 'FanDuel' },
    ]
    const pick = {
      playerName: 'Cam Smith',
      propType: 'batter_hits',
      prediction: 'over',
      threshold: 1.5,
    }
    expect(matchClosingQuote(pick, quotes)).toBeNull()
    const nearest = matchClosingQuoteOrNearest(pick, quotes)
    expect(nearest).toMatchObject({
      threshold: 0.5,
      odds: -115,
      sameLine: false,
      matchKind: 'nearest_line',
      oppositeOdds: -105,
    })
  })
})

describe('post-start close flagging', () => {
  test('flags capture at or after game start and excludes it from CLV', () => {
    const row = {
      gameIdRef: 'g1',
      odds: 150,
      closeOdds: 130,
      threshold: 0.5,
      closeLine: 0.5,
      closeCapturedAt: '2026-11-28T20:30:00.000Z',
      entryMedianOdds: -110,
      entryOppMedianOdds: -110,
      entryLadderCapturedAt: '2026-11-28T12:00:00.000Z',
      closeOppositeOdds: 110,
    }
    const game = { id: 'g1', date: '2026-11-26T00:00:00.000Z' }
    expect(closeCapturedAfterStart(row, game)).toBe(true)
    const summary = summarizePublishedClv([row], {
      gamesById: new Map([['g1', game]]),
    })
    expect(summary.postStartClose).toBe(1)
    expect(summary.withClose).toBe(0)
    expect(summary.avgClvProb).toBeNull()
    expect(summary.movementAvgClvProb).toBeNull()
  })

  test('keeps a pre-start close in the CLV sample', () => {
    const row = {
      gameIdRef: 'g1',
      odds: 150,
      closeOdds: 130,
      threshold: 0.5,
      closeLine: 0.5,
      closeCapturedAt: '2026-11-26T00:00:00.000Z',
      entryBook: 'FanDuel',
    }
    const game = { id: 'g1', date: '2026-11-26T00:10:00.000Z' }
    expect(closeCapturedAfterStart(row, game)).toBe(false)
    const summary = summarizePublishedClv([row], {
      gamesById: new Map([['g1', game]]),
    })
    expect(summary.postStartClose).toBe(0)
    expect(summary.sameLine).toBe(1)
  })
})

describe('entry ladder snapshot', () => {
  test('stores best, median, opposite, book count, and captured-at from fetched quotes', () => {
    const ladder = entryLadderFromQuotes(
      [
        { book: 'FanDuel', american: -115, lastUpdate: '2026-11-04T12:00:00.000Z' },
        { book: 'DraftKings', american: -105, lastUpdate: '2026-11-04T12:05:00.000Z' },
        { book: 'BetMGM', american: -110, lastUpdate: '2026-11-04T12:01:00.000Z' },
      ],
      [
        { book: 'FanDuel', american: -105 },
        { book: 'DraftKings', american: -115 },
        { book: 'BetMGM', american: -110 },
      ],
    )
    expect(ladder.entryBestOdds).toBe(-105)
    expect(ladder.entryBestBook).toBe('DraftKings')
    expect(ladder.entryMedianOdds).toBe(-110)
    expect(ladder.entryOppMedianOdds).toBe(-110)
    expect(ladder.entryLadderNumBooks).toBe(3)
    expect(ladder.entryLadderCapturedAt).toBe('2026-11-04T12:05:00.000Z')
  })

  test('opposite fields stay null when that side was not fetched', () => {
    const ladder = entryLadderFromQuotes([
      { book: 'FanDuel', american: -110 },
    ], [])
    expect(ladder.entryMedianOdds).toBe(-110)
    expect(ladder.entryOppBestOdds).toBeNull()
    expect(ladder.entryOppMedianOdds).toBeNull()
  })

  test('missing entryBook is counted, not invented', () => {
    expect(missingEntryBook({ odds: -110 })).toBe(true)
    expect(missingEntryBook({ odds: -110, entryBook: 'FanDuel' })).toBe(false)
    const summary = summarizePublishedClv([
      { odds: -110, closeOdds: -105, threshold: 0.5, closeLine: 0.5 },
      { odds: -110, closeOdds: -105, threshold: 0.5, closeLine: 0.5, entryBook: 'DK' },
    ])
    expect(summary.missingEntryBook).toBe(1)
  })
})
