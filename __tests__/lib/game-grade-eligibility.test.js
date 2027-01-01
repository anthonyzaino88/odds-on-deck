import {
  aggregateParlayOutcomes,
  canGradeFromGame,
  classifyEspnCompetition,
  classifyGameForGrading,
  isEspnCompetitionGradeable,
  isImpossibleMlbFinal,
  attachSettledParlayOdds,
  etDateKey,
  GAME_FINISH_GRACE_MS,
  parlayOddsForUnits,
  pickRecordedAfterGameFinished,
  planStatLookupFromGame,
  settledParlayDecimalOdds,
  shouldVoidFromGame,
  voidPropValidationPatch,
} from '../../lib/game-grade-eligibility.js'
import { planGameLineSettlement, shouldGradeGameLine } from '../../lib/game-lines.js'
import { unitsFromResult } from '../../lib/odds-units.js'
import { planPlayerStatValidation } from '../../lib/pending-props.js'
import {
  applyUnplayedGradeRepairs,
  describeLegRepairWrite,
  describePropRepairWrite,
  etDayStartUtc,
  gameMatchesScope,
  loadUnplayedValidations,
  parseUnplayedGradeArgs,
  planUnplayedGameGradeRepair,
  requireUnplayedGradeApplyKey,
  UNPLAYED_PROP_SELECT,
} from '../../lib/unplayed-game-grades.js'
import {
  aggregateFeaturedParlayOutcome,
  gradeFeaturedParlayFromValidations,
  gradePropLegFromValidation,
  isUsablePropValidation,
  resolveFeaturedHistoryLegOutcome,
} from '../../lib/featured-parlays.js'

const BAL_NYY_RAINOUT = {
  id: 'BAL_at_NYY_2026-09-27',
  sport: 'mlb',
  status: 'cancelled',
  homeScore: 0,
  awayScore: 0,
  date: '2026-09-27T23:05:00.000Z',
  home: { abbr: 'NYY' },
  away: { abbr: 'BAL' },
}

function mlbGame(overrides = {}) {
  return {
    id: 'BOS_at_NYY_2026-09-26',
    sport: 'mlb',
    status: 'final',
    homeScore: 5,
    awayScore: 3,
    date: '2026-09-26T23:05:00.000Z',
    home: { abbr: 'NYY' },
    away: { abbr: 'BOS' },
    ...overrides,
  }
}

describe('classifyGameForGrading', () => {
  test('postponed 0-0 is held, never graded', () => {
    const game = mlbGame({ status: 'postponed', homeScore: 0, awayScore: 0 })
    expect(classifyGameForGrading(game)).toEqual({ action: 'hold', reason: 'postponed' })
    expect(canGradeFromGame(game)).toBe(false)
    expect(shouldVoidFromGame(game)).toBe(false)
    expect(shouldGradeGameLine(game)).toBe(false)
  })

  test('cancelled BAL@NYY rainout is void, not a 0-0 push', () => {
    expect(classifyGameForGrading(BAL_NYY_RAINOUT)).toEqual({ action: 'void', reason: 'cancelled' })
    expect(canGradeFromGame(BAL_NYY_RAINOUT)).toBe(false)
    expect(shouldVoidFromGame(BAL_NYY_RAINOUT)).toBe(true)
    expect(shouldGradeGameLine(BAL_NYY_RAINOUT)).toBe(false)
    expect(voidPropValidationPatch(new Date('2026-10-01T00:00:00Z'), BAL_NYY_RAINOUT)).toMatchObject({
      result: 'void',
      status: 'manual_closed',
      actualValue: null,
    })
  })

  test('suspended and delayed stay pending', () => {
    expect(classifyGameForGrading(mlbGame({ status: 'suspended', homeScore: 3, awayScore: 2 })).action).toBe('hold')
    expect(classifyGameForGrading(mlbGame({ status: 'delayed', homeScore: 0, awayScore: 0 })).action).toBe('hold')
  })

  test('in-progress is held even with scores', () => {
    const live = mlbGame({ status: 'in_progress', homeScore: 2, awayScore: 1 })
    expect(classifyGameForGrading(live)).toEqual({ action: 'hold', reason: 'in_progress' })
    expect(canGradeFromGame(live)).toBe(false)
    expect(shouldGradeGameLine(live)).toBe(false)
  })

  test('genuine MLB final still grades', () => {
    const final = mlbGame()
    expect(classifyGameForGrading(final)).toEqual({ action: 'grade', reason: 'final' })
    expect(canGradeFromGame(final)).toBe(true)
    expect(shouldGradeGameLine(final)).toBe(true)
  })

  test('MLB 0-0 marked final is held — not a possible result', () => {
    const fake = mlbGame({ status: 'final', homeScore: 0, awayScore: 0 })
    expect(isImpossibleMlbFinal(fake)).toBe(true)
    expect(classifyGameForGrading(fake)).toEqual({ action: 'hold', reason: 'mlb_unplayed_0_0' })
    expect(canGradeFromGame(fake)).toBe(false)
    expect(shouldGradeGameLine(fake)).toBe(false)
  })

  test('not_needed if-necessary games void instead of grading', () => {
    const game = mlbGame({ status: 'not_needed', homeScore: 0, awayScore: 0 })
    expect(classifyGameForGrading(game)).toEqual({ action: 'void', reason: 'cancelled' })
    expect(shouldVoidFromGame(game)).toBe(true)
    expect(canGradeFromGame(game)).toBe(false)
  })

  test('NHL / NFL 0-0 finals remain gradeable', () => {
    const nhl = { sport: 'nhl', status: 'final', homeScore: 0, awayScore: 0 }
    const nfl = { sport: 'nfl', status: 'final', homeScore: 0, awayScore: 0 }
    expect(canGradeFromGame(nhl)).toBe(true)
    expect(canGradeFromGame(nfl)).toBe(true)
    expect(shouldGradeGameLine(nhl)).toBe(true)
    expect(shouldGradeGameLine(nfl)).toBe(true)
    expect(canGradeFromGame({ ...nhl, status: 'postponed' })).toBe(false)
    expect(canGradeFromGame({ ...nfl, status: 'cancelled' })).toBe(false)
  })
})

describe('planStatLookupFromGame / player props', () => {
  const yesterday = new Date('2026-10-01T16:00:00.000Z')

  test('date-before-yesterday does not grade a postponed rainout', () => {
    const plan = planStatLookupFromGame({
      ...BAL_NYY_RAINOUT,
      status: 'postponed',
    }, { now: yesterday })
    expect(plan).toEqual({ action: 'hold', reason: 'postponed' })
  })

  test('cancelled rainout is voided instead of looking up actual=0', () => {
    expect(planStatLookupFromGame(BAL_NYY_RAINOUT, { now: yesterday })).toEqual({
      action: 'void',
      reason: 'cancelled',
    })
    expect(planPlayerStatValidation(
      { source: 'system_generated', propType: 'batter_hits' },
      BAL_NYY_RAINOUT,
      { now: yesterday },
    ).action).toBe('void')
  })

  test('genuine final looks up stats', () => {
    expect(planStatLookupFromGame(mlbGame(), { now: yesterday }).action).toBe('lookup')
  })

  test('in-progress does not use the past-date shortcut', () => {
    expect(planStatLookupFromGame(
      mlbGame({ status: 'in_progress', date: '2026-09-28T23:00:00.000Z' }),
      { now: yesterday },
    )).toEqual({ action: 'hold', reason: 'in_progress' })
  })

  test('stuck scheduled row with a real score can still look up', () => {
    expect(planStatLookupFromGame(
      mlbGame({ status: 'scheduled', homeScore: 7, awayScore: 2, date: '2026-09-28T23:00:00.000Z' }),
      { now: yesterday },
    )).toEqual({ action: 'lookup', reason: 'past_with_scores' })
  })

  test('unknown stuck status with a real score can still look up', () => {
    expect(planStatLookupFromGame(
      mlbGame({ status: 'mystery', homeScore: 7, awayScore: 2, date: '2026-09-28T23:00:00.000Z' }),
      { now: yesterday },
    )).toEqual({ action: 'lookup', reason: 'past_with_scores' })
  })

  test('unzoned Game.date is treated as UTC for the 7-day hold', () => {
    expect(planStatLookupFromGame(
      mlbGame({
        status: 'postponed',
        homeScore: 0,
        awayScore: 0,
        date: '2026-09-20T23:00:00',
      }),
      { now: new Date('2026-10-01T16:00:00.000Z') },
    )).toEqual({ action: 'needs_review', reason: 'hold_timeout' })
  })

  test('etDateKey treats zoneless stored timestamps as UTC', () => {
    expect(etDateKey('2026-10-01T23:10:03.202')).toBe(etDateKey('2026-10-01T23:10:03.202Z'))
    expect(etDateKey('2026-10-01T23:10:03.202')).toBe('2026-10-01')
  })

  test('postponed older than 7 days moves to needs_review', () => {
    expect(planStatLookupFromGame(
      mlbGame({
        status: 'postponed',
        homeScore: 0,
        awayScore: 0,
        date: '2026-09-20T23:00:00.000Z',
      }),
      { now: new Date('2026-10-01T16:00:00.000Z') },
    )).toEqual({ action: 'needs_review', reason: 'hold_timeout' })
  })

  test('suspended inside the 7-day window stays pending', () => {
    expect(planStatLookupFromGame(
      mlbGame({
        status: 'suspended',
        homeScore: 3,
        awayScore: 2,
        date: '2026-09-29T23:00:00.000Z',
      }),
      { now: new Date('2026-10-01T16:00:00.000Z') },
    )).toEqual({ action: 'hold', reason: 'suspended' })
  })

  test('stuck scheduled MLB 0-0 is not a shortcut to actual=0', () => {
    expect(planStatLookupFromGame(
      mlbGame({ status: 'scheduled', homeScore: 0, awayScore: 0, date: '2026-09-27T23:00:00.000Z' }),
      { now: yesterday },
    ).action).toBe('hold')
  })

  test('game_line rows still skip player-stat validation', () => {
    expect(planPlayerStatValidation(
      { source: 'game_line', propType: 'moneyline' },
      mlbGame(),
    )).toEqual({ action: 'skip_game_line', reason: 'source_game_line' })
  })

  test('does not grade a pick recorded after its attached game already finished', () => {
    const septFinal = mlbGame({
      id: 'DAL_at_NYG_2026-09-13',
      sport: 'nfl',
      date: '2026-09-13T17:00:00.000Z',
      status: 'final',
      homeScore: 40,
      awayScore: 37,
    })
    const recordedAt = '2026-12-30T16:00:00.000Z'
    expect(pickRecordedAfterGameFinished({ timestamp: recordedAt }, septFinal)).toBe(true)
    expect(planStatLookupFromGame(septFinal, { recordedAt })).toEqual({
      action: 'needs_review',
      reason: 'recorded_after_final',
    })
    expect(planPlayerStatValidation(
      { source: 'system_generated', propType: 'player_reception_yds', timestamp: recordedAt },
      septFinal,
    )).toEqual({ action: 'needs_review', reason: 'recorded_after_final' })
    expect(planGameLineSettlement(septFinal, { recordedAt })).toEqual({
      action: 'needs_review',
      reason: 'recorded_after_final',
    })
  })

  test('a pick recorded before kickoff of a now-final game still grades', () => {
    const janGame = mlbGame({
      date: '2027-01-03T18:00:00.000Z',
      status: 'final',
    })
    const recordedAt = '2026-12-30T16:00:00.000Z'
    expect(pickRecordedAfterGameFinished({ timestamp: recordedAt }, janGame)).toBe(false)
    expect(planStatLookupFromGame(janGame, { recordedAt }).action).toBe('lookup')
    expect(planGameLineSettlement(janGame, { recordedAt }).action).toBe('grade')
  })

  test('a live pick recorded during the game still grades after it is final', () => {
    const kickoff = Date.parse('2026-09-26T23:05:00.000Z')
    const during = new Date(kickoff + 60 * 60 * 1000).toISOString()
    expect(during).not.toBe('')
    expect(GAME_FINISH_GRACE_MS).toBeGreaterThan(4 * 60 * 60 * 1000)
    expect(pickRecordedAfterGameFinished({ timestamp: during }, mlbGame())).toBe(false)
    expect(planStatLookupFromGame(mlbGame(), { recordedAt: during }).action).toBe('lookup')
  })
})

describe('ESPN completeness', () => {
  test('STATUS_POSTPONED / cancelled are not gradeable even when state=post', () => {
    expect(isEspnCompetitionGradeable({
      status: { type: { completed: false, state: 'post', name: 'STATUS_POSTPONED', detail: 'Postponed' } },
    })).toBe(false)
    expect(classifyEspnCompetition({
      status: { type: { state: 'post', name: 'STATUS_CANCELED', detail: 'Cancelled' } },
    }).action).toBe('void')
  })

  test('true finals still grade', () => {
    expect(isEspnCompetitionGradeable({
      status: { type: { completed: true, state: 'post', name: 'STATUS_FINAL' } },
    })).toBe(true)
  })

  test('in-progress is not complete', () => {
    expect(isEspnCompetitionGradeable({
      status: { type: { completed: false, state: 'in', name: 'STATUS_IN_PROGRESS' } },
    })).toBe(false)
  })
})

describe('aggregateParlayOutcomes voids drop out', () => {
  test('void + two wins is a win', () => {
    expect(aggregateParlayOutcomes(['won', 'void', 'won'])).toBe('won')
    expect(aggregateFeaturedParlayOutcome(['won', 'void', 'won'])).toBe('won')
  })

  test('void + loss is a loss', () => {
    expect(aggregateParlayOutcomes(['void', 'lost', 'won'])).toBe('lost')
  })

  test('all void is a refunded push', () => {
    expect(aggregateParlayOutcomes(['void', 'void'])).toBe('push')
  })

  test('unresolved remaining legs stay pending', () => {
    expect(aggregateParlayOutcomes(['void', 'won', null])).toBe('pending')
  })

  test('genuine push still pushes the card', () => {
    expect(aggregateParlayOutcomes(['won', 'push'])).toBe('push')
  })

  test('normal 3-leg finals are unchanged', () => {
    expect(aggregateParlayOutcomes(['won', 'won', 'won'])).toBe('won')
    expect(aggregateParlayOutcomes(['won', 'lost', 'won'])).toBe('lost')
    expect(aggregateParlayOutcomes(['won', null, 'won'])).toBe('pending')
  })

  test('a known loss settles before remaining legs (builder and Featured)', () => {
    expect(aggregateParlayOutcomes(['won', 'lost', null])).toBe('lost')
  })
})

describe('settled odds after a void', () => {
  test('3-leg +100 card with one void books +3u not +7u', () => {
    const legs = [
      { odds: 100, outcome: 'won' },
      { odds: 100, outcome: 'void' },
      { odds: 100, outcome: 'won' },
    ]
    expect(settledParlayDecimalOdds(legs)).toBe(4)
    expect(unitsFromResult(settledParlayDecimalOdds(legs), 'won')).toBe(3)
    expect(unitsFromResult(8, 'won')).toBe(7)
    expect(parlayOddsForUnits({ totalOdds: 8, legs })).toBe(4)
  })

  test('settle always writes remaining-leg odds; missing remaining odds goes to needs_review', () => {
    const restored = attachSettledParlayOdds({}, [
      { odds: 100, outcome: 'won' },
      { odds: 100, outcome: 'won' },
      { odds: 100, outcome: 'won' },
    ], ['won', 'won', 'won'])
    expect(restored.totalOdds).toBe(8)

    const missing = attachSettledParlayOdds({
      status: 'won',
      outcome: 'won',
      actualResult: '2 remaining legs won (1 voided)',
    }, [
      { odds: 100 },
      { odds: null },
      { odds: 100 },
    ], ['won', 'won', 'void'], { postedOdds: 8 })
    expect(missing.status).toBe('needs_review')
    expect(missing.totalOdds).toBeUndefined()
    expect(missing.actualResult).toMatch(/postedOdds:8/)
  })

  test('already-lost parlay with a void leg and a missing price settles lost', () => {
    const lost = attachSettledParlayOdds({
      status: 'lost',
      outcome: 'lost',
      actualResult: 'Lost on: Judge',
    }, [
      { odds: 100 },
      { odds: 100 },
      { odds: null },
    ], ['lost', 'void', 'pending'], { postedOdds: 8 })
    expect(lost.status).toBe('lost')
    expect(lost.outcome).toBe('lost')
    expect(lost.totalOdds).toBeUndefined()
  })
})

describe('planGameLineSettlement', () => {
  test('voids cancelled, grades real finals, skips postponed', () => {
    const now = new Date('2026-09-28T16:00:00.000Z')
    expect(planGameLineSettlement(BAL_NYY_RAINOUT)).toEqual({ action: 'void' })
    expect(planGameLineSettlement(mlbGame())).toEqual({ action: 'grade' })
    expect(planGameLineSettlement(
      mlbGame({ status: 'postponed', homeScore: 0, awayScore: 0 }),
      { now },
    )).toEqual({
      action: 'skip',
    })
    expect(planGameLineSettlement(
      mlbGame({ status: 'in_progress', homeScore: 2, awayScore: 1 }),
      { now },
    )).toEqual({
      action: 'skip',
    })
  })

  test('postponed game_line older than 7 days moves to needs_review', () => {
    expect(planGameLineSettlement(
      mlbGame({
        status: 'postponed',
        homeScore: 0,
        awayScore: 0,
        date: '2026-09-20T23:00:00.000Z',
      }),
      { now: new Date('2026-10-01T16:00:00.000Z') },
    )).toEqual({ action: 'needs_review', reason: 'hold_timeout' })
  })
})

describe('featured void from cancelled PropValidation', () => {
  test('void result wins over leftover actual=0', () => {
    expect(gradePropLegFromValidation(
      { threshold: 1.5, selection: 'over' },
      { status: 'manual_closed', result: 'void', actualValue: 0 },
    )).toBe('void')
    expect(resolveFeaturedHistoryLegOutcome({
      selection: 'over',
      threshold: 1.5,
      validationResult: 'void',
    })).toBe('void')
  })

  test('manual_closed with null actual and null result is not a Featured loss', () => {
    expect(isUsablePropValidation({
      status: 'manual_closed',
      result: null,
      actualValue: null,
    })).toBe(false)
    expect(gradePropLegFromValidation(
      { threshold: 1.5, selection: 'over' },
      { status: 'manual_closed', result: null, actualValue: null },
    )).toBeNull()
  })

  test('a cancelled-game void drops out of a Featured card', () => {
    const legs = [
      { playerName: 'A', propType: 'hits', selection: 'over', threshold: 0.5, gameIdRef: 'g1' },
      { playerName: 'B', propType: 'hits', selection: 'over', threshold: 0.5, gameIdRef: 'g2' },
      { playerName: 'C', propType: 'hits', selection: 'over', threshold: 0.5, gameIdRef: BAL_NYY_RAINOUT.id },
    ]
    const validations = [
      { playerName: 'A', propType: 'hits', status: 'completed', actualValue: 1, result: 'correct', gameIdRef: 'g1' },
      { playerName: 'B', propType: 'hits', status: 'completed', actualValue: 2, result: 'correct', gameIdRef: 'g2' },
      { playerName: 'C', propType: 'hits', status: 'manual_closed', actualValue: 0, result: 'void', gameIdRef: BAL_NYY_RAINOUT.id },
    ]
    const grade = gradeFeaturedParlayFromValidations(legs, validations)
    expect(grade.legOutcomes.map((row) => row.outcome)).toEqual(['won', 'won', 'void'])
    expect(grade.parlayOutcome).toBe('won')
  })
})

describe('unplayed-game grade report planner', () => {
  test('dry-run is default; --apply is explicit', () => {
    expect(parseUnplayedGradeArgs([])).toEqual({
      apply: false,
      help: false,
      game: null,
      sport: null,
      from: null,
      to: null,
    })
    expect(parseUnplayedGradeArgs(['--apply', '--sport', 'mlb', '--game', 'BAL_at_NYY_2026-09-27'])).toEqual({
      apply: true,
      help: false,
      game: 'BAL_at_NYY_2026-09-27',
      sport: 'mlb',
      from: null,
      to: null,
    })
  })

  test('--apply refuses anon / missing secret key', () => {
    expect(() => requireUnplayedGradeApplyKey({
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon',
    })).toThrow(/SUPABASE_SECRET_KEY/)
    expect(requireUnplayedGradeApplyKey({ SUPABASE_SECRET_KEY: 'secret' })).toBe('secret')
    expect(requireUnplayedGradeApplyKey({ SUPABASE_SERVICE_ROLE_KEY: 'role' })).toBe('role')
  })

  test('delayed games are not flagged', () => {
    const plan = planUnplayedGameGradeRepair({
      games: [mlbGame({ id: 'delayed-1', status: 'delayed', homeScore: 0, awayScore: 0 })],
      validations: [{
        id: 'pv-delay',
        status: 'completed',
        result: 'incorrect',
        actualValue: 0,
        gameIdRef: 'delayed-1',
      }],
    })
    expect(plan.games).toHaveLength(0)
    expect(plan.props).toHaveLength(0)
  })

  test('rerun after a partial abort still resets when stored status disagrees', () => {
    const plan = planUnplayedGameGradeRepair({
      games: [BAL_NYY_RAINOUT],
      validations: [],
      parlays: [{
        id: 'parlay-partial',
        status: 'lost',
        outcome: 'lost',
        totalOdds: 8,
        legs: [
          { id: 'leg-voided', parlayId: 'parlay-partial', outcome: 'void', odds: 100, gameIdRef: BAL_NYY_RAINOUT.id },
          { id: 'leg-ok', parlayId: 'parlay-partial', outcome: 'won', odds: 100, gameIdRef: mlbGame().id },
        ],
      }],
    })
    expect(plan.legs).toHaveLength(0)
    expect(plan.parlays).toEqual([expect.objectContaining({ id: 'parlay-partial' })])
  })

  test('correctly settled parlays on flagged games do not reset (dry-run converges)', () => {
    const postponed = mlbGame({
      id: 'CHW_at_HOU_2026-09-29',
      status: 'postponed',
      homeScore: 0,
      awayScore: 0,
    })
    const wonAfterVoid = planUnplayedGameGradeRepair({
      games: [BAL_NYY_RAINOUT, mlbGame()],
      parlays: [{
        id: 'won-after-void',
        status: 'won',
        outcome: 'won',
        totalOdds: 4,
        legs: [
          { id: 'void-leg', outcome: 'void', odds: 100, gameIdRef: BAL_NYY_RAINOUT.id },
          { id: 'won-a', outcome: 'won', odds: 100, gameIdRef: mlbGame().id },
          { id: 'won-b', outcome: 'won', odds: 100, gameIdRef: mlbGame().id },
        ],
      }],
    })
    expect(wonAfterVoid.legs).toHaveLength(0)
    expect(wonAfterVoid.parlays).toHaveLength(0)

    const lostWithPending = planUnplayedGameGradeRepair({
      games: [postponed, mlbGame()],
      parlays: [{
        id: 'lost-pending-postponed',
        status: 'lost',
        outcome: 'lost',
        totalOdds: 4,
        legs: [
          { id: 'lost-final', outcome: 'lost', odds: 100, gameIdRef: mlbGame().id },
          { id: 'pending-post', outcome: 'pending', odds: 100, gameIdRef: postponed.id },
        ],
      }],
    })
    expect(lostWithPending.legs).toHaveLength(0)
    expect(lostWithPending.parlays).toHaveLength(0)
  })

  test('8:10 PM ET kickoff stays on that ET day for --from/--to', () => {
    const lateEt = {
      id: 'late-et',
      sport: 'mlb',
      date: '2026-09-28T00:10:00.000Z',
    }
    expect(gameMatchesScope(lateEt, { from: '2026-09-27', to: '2026-09-27' })).toBe(true)
    expect(gameMatchesScope(lateEt, { from: '2026-09-28', to: '2026-09-28' })).toBe(false)
    expect(gameMatchesScope({ ...lateEt, date: '2026-09-28T00:10:00' }, { from: '2026-09-27', to: '2026-09-27' })).toBe(true)
    expect(etDayStartUtc('2026-09-27').toISOString()).toBe('2026-09-27T04:00:00.000Z')
  })

  test('apply throws on 0 rows affected so a partial abort can retry', async () => {
    const plan = {
      props: [{ id: 'pv-1', action: 'void', gameStatus: 'cancelled' }],
      legs: [],
      parlays: [],
    }
    await expect(applyUnplayedGradeRepairs(plan, {
      writeProp: async () => ({ data: [], error: null, count: 0 }),
      writeLeg: async () => ({ data: [], error: null, count: 0 }),
      writeParlay: async () => ({ data: [], error: null, count: 0 }),
    })).rejects.toThrow(/affected 0 rows/)
  })

  test('flags settled props and legs on the BAL@NYY rainout', () => {
    const plan = planUnplayedGameGradeRepair({
      games: [BAL_NYY_RAINOUT, mlbGame()],
      validations: [
        {
          id: 'pv-bad',
          playerName: 'Aaron Judge',
          propType: 'batter_hits',
          status: 'completed',
          result: 'incorrect',
          actualValue: 0,
          gameIdRef: BAL_NYY_RAINOUT.id,
        },
        {
          id: 'pv-ok',
          playerName: 'Other',
          propType: 'batter_hits',
          status: 'completed',
          result: 'correct',
          actualValue: 2,
          gameIdRef: mlbGame().id,
        },
      ],
      parlays: [{
        id: 'parlay-1',
        status: 'lost',
        outcome: 'lost',
        legs: [
          { id: 'leg-1', parlayId: 'parlay-1', selection: 'NYY', betType: 'moneyline', outcome: 'push', gameIdRef: BAL_NYY_RAINOUT.id },
          { id: 'leg-2', parlayId: 'parlay-1', selection: 'BOS', betType: 'moneyline', outcome: 'won', gameIdRef: mlbGame().id },
        ],
      }],
    })

    expect(plan.props).toHaveLength(1)
    expect(plan.props[0].id).toBe('pv-bad')
    expect(plan.props[0].action).toBe('void')
    expect(plan.legs).toHaveLength(1)
    expect(plan.legs[0].id).toBe('leg-1')
    expect(plan.parlays).toHaveLength(1)
    expect(describePropRepairWrite(plan.props[0]).result).toBe('void')
    expect(describeLegRepairWrite(plan.legs[0]).outcome).toBe('void')
  })

  test('already-voided rows and genuine finals are left alone', () => {
    const plan = planUnplayedGameGradeRepair({
      games: [BAL_NYY_RAINOUT, mlbGame()],
      validations: [{
        id: 'pv-void',
        status: 'manual_closed',
        result: 'void',
        actualValue: null,
        gameIdRef: BAL_NYY_RAINOUT.id,
      }],
      parlays: [{
        id: 'ok',
        status: 'won',
        legs: [{ id: 'leg-ok', outcome: 'won', gameIdRef: mlbGame().id }],
      }],
    })
    expect(plan.props).toHaveLength(0)
    expect(plan.legs).toHaveLength(0)
    expect(plan.parlays).toHaveLength(0)
  })

  test('postponed grades requeue to pending instead of void', () => {
    const postponed = mlbGame({
      id: 'CHW_at_HOU_2026-09-29',
      status: 'postponed',
      homeScore: 0,
      awayScore: 0,
    })
    const plan = planUnplayedGameGradeRepair({
      games: [postponed],
      validations: [{
        id: 'pv-post',
        status: 'completed',
        result: 'incorrect',
        actualValue: 0,
        gameIdRef: postponed.id,
      }],
      parlays: [],
    })
    expect(plan.props[0].action).toBe('hold')
    expect(describePropRepairWrite(plan.props[0])).toMatchObject({
      status: 'pending',
      result: null,
      actualValue: null,
    })
  })

  test('prop repair writes keep cohort tags on void and requeue', () => {
    const notes = 'tier:elite,auto-saved | cohort:shadow-published'
    const voidWrite = describePropRepairWrite({
      action: 'void',
      gameStatus: 'cancelled',
      sport: 'nhl',
      notes,
    }, new Date('2026-10-29T00:00:00Z'))
    expect(voidWrite.notes).toMatch(/cohort:shadow-published/)
    expect(voidWrite.notes).toMatch(/voided/)
    expect(voidWrite.result).toBe('void')

    const requeueWrite = describePropRepairWrite({
      action: 'hold',
      gameStatus: 'postponed',
      reason: 'postponed',
      notes,
    })
    expect(requeueWrite.notes).toBe(
      'cohort:shadow-published | Requeued — game postponed is not a true final',
    )
    expect(requeueWrite.status).toBe('pending')
  })

  test('unplayed loader selects notes so --apply preserves the shadow tag end to end', async () => {
    expect(UNPLAYED_PROP_SELECT).toMatch(/\bnotes\b/)
    const postponed = mlbGame({
      id: 'CHW_at_HOU_2026-09-29',
      status: 'postponed',
      homeScore: 0,
      awayScore: 0,
    })
    const row = {
      id: 'pv-shadow',
      propId: 'p1',
      playerName: 'Auston Matthews',
      propType: 'player_shots_on_goal',
      result: 'incorrect',
      status: 'completed',
      actualValue: 0,
      gameIdRef: postponed.id,
      sport: 'nhl',
      notes: 'cohort:shadow-published',
    }
    const captured = []
    const supabase = {
      from: (table) => {
        expect(table).toBe('PropValidation')
        const chain = {
          select: (cols) => {
            captured.push(cols)
            return chain
          },
          in: () => chain,
          order: () => chain,
          range: async () => ({ data: [row], error: null }),
        }
        return chain
      },
    }

    const validations = await loadUnplayedValidations(supabase, [postponed.id])
    expect(captured[0]).toBe(UNPLAYED_PROP_SELECT)
    expect(validations[0].notes).toBe('cohort:shadow-published')

    const plan = planUnplayedGameGradeRepair({
      games: [postponed],
      validations,
      parlays: [],
    })
    expect(plan.props).toHaveLength(1)
    expect(plan.props[0].notes).toBe('cohort:shadow-published')
    const payload = describePropRepairWrite(plan.props[0])
    expect(payload.status).toBe('pending')
    expect(payload.notes).toBe(
      'cohort:shadow-published | Requeued — game postponed is not a true final',
    )
  })
})
