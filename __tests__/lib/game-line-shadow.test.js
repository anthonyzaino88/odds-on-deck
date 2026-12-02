import {
  GAME_LINE_SKIP_REASONS,
  SIDES_TOTALS_COHORT_TAG,
  formatGameLineRecorderSection,
  emptyGameLineRecorderSummary,
  bumpGameLineSkip,
  gradeGameLineFromScores,
  isPublicGameLine,
  selectGameLines,
} from '../../lib/game-lines.js'
import {
  GAME_LINE_SHADOW_SPORTS,
  GAME_LINE_TOTALS_HEURISTIC_TAG,
  attachShadowGameLineCloses,
  chooseShadowGameLineSurvivor,
  duplicateShadowGameLineVoidPatch,
  NFL_PRE_RS_FILTER_FEATURE,
  NFL_REGULAR_SEASON_FINALS_NOTES_TAG,
  gameLineShadowPersistNotes,
  gameLineShadowPropId,
  nflV110ShadowFeatureGroup,
  planNflV110PreRsFilterRetag,
  shouldTagNflRegularSeasonFinals,
  isReportableShadowGameLineRecord,
  isReusableShadowGameLineRow,
  inspectGameLineShadowSnapshot,
  isShadowGameLineRecord,
  loadShadowGameLineClosingOdds,
  matchShadowGameLineClosingOdds,
  modelVersionFromNotes,
} from '../../lib/game-line-shadow.js'
import {
  NFL_SELECTION_MODEL_VERSION,
  calculateNFLSelection,
} from '../../lib/nfl-selection-model.js'
import {
  SHADOW_PUBLISHED_COHORT_TAG,
  isPrivateShadowPublished,
  isPublishedPick,
  isSidesTotalsPick,
  filterPublicArchiveRows,
  summarizeSidesTotals,
  withAppendedCohortTag,
  withoutPrivateShadowPublished,
} from '../../lib/published-picks.js'
import { inspectGameLineSnapshot } from '../../lib/picks.js'
import { CLOSE_CAPTURE_PASS_NEAR_START } from '../../lib/closing-line.js'
import {
  formatGameLineShadowGroup,
  groupGameLineShadowPicks,
  runReportGameLineShadow,
  summarizeGameLineShadowGroup,
} from '../../scripts/report-game-line-shadow.js'

const NOW = new Date('2025-12-15T18:00:00.000Z')
const FUTURE = '2025-12-21T18:00:00.000Z'

function scoringTeam(abbr, record, extras = {}) {
  return {
    abbr,
    last10Record: record,
    season: '2025',
    statsKind: 'season',
    statsCapturedAt: '2025-12-12T00:00:00.000Z',
    dataThrough: '2025-12-12T00:00:00.000Z',
    avgPointsLast10: abbr === 'KC' ? 28 : 19,
    avgPointsAllowedLast10: abbr === 'KC' ? 17 : 24,
    gamesPlayed: 16,
    ...extras,
  }
}

const h2h = {
  id: 'odd-h2h-1',
  gameId: 'g-nfl-1',
  book: 'DraftKings',
  market: 'h2h',
  priceHome: -110,
  priceAway: -110,
  ts: '2025-12-15T17:00:00.000Z',
}

const totals = {
  id: 'odd-tot-1',
  gameId: 'g-nfl-1',
  book: 'DraftKings',
  market: 'totals',
  total: 44.5,
  priceHome: -110,
  priceAway: -110,
  ts: '2025-12-15T17:00:00.000Z',
}

function nflGame(overrides = {}) {
  return {
    id: 'g-nfl-1',
    sport: 'nfl',
    season: '2025',
    date: FUTURE,
    status: 'scheduled',
    home: scoringTeam('KC', '12-4'),
    away: scoringTeam('DEN', '4-12'),
    ...overrides,
  }
}

function nflSelection(game = nflGame(), odds = [h2h, totals]) {
  return calculateNFLSelection(game, odds, { now: NOW })
}

function nhlGame(overrides = {}) {
  return {
    id: 'g-nhl-1',
    sport: 'nhl',
    date: FUTURE,
    status: 'scheduled',
    home: { abbr: 'ANA' },
    away: { abbr: 'NSH' },
    ...overrides,
  }
}

describe('inspectGameLineShadowSnapshot', () => {
  test('records one NFL moneyline and one v1.1.0 total while public inspect stays empty', () => {
    const game = nflGame()
    const selection = nflSelection(game)
    const edge = {
      modelRun: NFL_SELECTION_MODEL_VERSION,
      payload: selection,
      eligibleForPublic: false,
    }

    const publicInspect = inspectGameLineSnapshot({
      game,
      edge,
      oddsRows: [h2h, totals],
      now: NOW,
    })
    expect(publicInspect.picks).toEqual([])
    expect(selectGameLines(publicInspect.picks)).toEqual([])

    const shadow = inspectGameLineShadowSnapshot({
      game,
      edge,
      oddsRows: [h2h, totals],
      now: NOW,
    })
    const types = shadow.picks.map((pick) => pick.type).sort()
    expect(types).toEqual(['moneyline', 'total'])
    expect(shadow.picks.every((pick) => pick.shadow === true)).toBe(true)
    expect(shadow.picks.every((pick) => pick.eligibleForPublic === false)).toBe(true)
    expect(shadow.picks.every((pick) => pick.modelVersion === NFL_SELECTION_MODEL_VERSION)).toBe(true)
    expect(shadow.picks.filter((pick) => pick.type === 'moneyline')).toHaveLength(1)
    expect(shadow.picks.filter((pick) => pick.type === 'total')).toHaveLength(1)
    const total = shadow.picks.find((pick) => pick.type === 'total')
    expect(total.totalsHeuristic).toBe(false)
    expect(total.threshold).toBe(44.5)
    expect(shadow.picks.every((pick) => isPublicGameLine(pick, NOW))).toBe(false)
  })

  test('records an NHL moneyline below the 5% floor and still emits one total', () => {
    const game = nhlGame()
    const shadow = inspectGameLineShadowSnapshot({
      game,
      edge: {
        modelRun: 'nhl-gd-v0.2.0',
        edgeMlAway: 0.0318,
        payload: {
          sport: 'nhl',
          modelVersion: 'nhl-gd-v0.2.0',
          rawModelProb: 0.4682,
          home: { gfPerGame: 2.8, gaPerGame: 3.1 },
          away: { gfPerGame: 3.4, gaPerGame: 2.7 },
        },
      },
      oddsRows: [
        { market: 'h2h', priceHome: -110, priceAway: -110, ts: FUTURE },
        { market: 'totals', total: 6.5, priceHome: -110, priceAway: -110, ts: FUTURE },
      ],
      now: NOW,
    })
    expect(shadow.picks.map((pick) => pick.type).sort()).toEqual(['moneyline', 'total'])
    const ml = shadow.picks.find((pick) => pick.type === 'moneyline')
    expect(ml.pick).toBe('NSH')
    expect(ml.edge).toBeGreaterThan(0)
    expect(ml.edge).toBeLessThan(0.05)
    expect(selectGameLines(shadow.picks)).toEqual([])
  })

  test('skips a live game and names the lock-time reason', () => {
    const shadow = inspectGameLineShadowSnapshot({
      game: nhlGame({ date: '2025-12-15T17:00:00.000Z', status: 'in_progress' }),
      edge: { modelRun: 'nhl-gd-v0.2.0', payload: { rawModelProb: 0.56 } },
      oddsRows: [h2h],
      now: NOW,
    })
    expect(shadow.picks).toEqual([])
    expect(shadow.skips[0].reason).toBe(GAME_LINE_SKIP_REASONS.LOCK_TIME)
    expect(shadow.skips[0].gameId).toBe('g-nhl-1')
  })

  test('skips a stale scheduled status after kickoff', () => {
    const game = nflGame({ date: '2025-12-15T17:00:00.000Z', status: 'scheduled' })
    const selection = nflSelection(game)
    const shadow = inspectGameLineShadowSnapshot({
      game,
      edge: { modelRun: NFL_SELECTION_MODEL_VERSION, payload: selection, eligibleForPublic: false },
      oddsRows: [h2h, totals],
      now: NOW,
    })
    expect(shadow.picks).toEqual([])
    expect(shadow.skips[0].reason).toBe(GAME_LINE_SKIP_REASONS.LOCK_TIME)
    expect(shadow.skips[0].gameId).toBe('g-nfl-1')
  })

  test('skips missing, empty, and unparseable start times', () => {
    const selection = nflSelection()
    const edge = { modelRun: NFL_SELECTION_MODEL_VERSION, payload: selection, eligibleForPublic: false }
    for (const date of [undefined, '', 'not-a-date']) {
      const game = nflGame({ date })
      const shadow = inspectGameLineShadowSnapshot({
        game,
        edge,
        oddsRows: [h2h, totals],
        now: NOW,
      })
      expect(shadow.picks).toEqual([])
      expect(shadow.skips[0].reason).toBe(GAME_LINE_SKIP_REASONS.LOCK_TIME)
    }
  })

  test('skips NFL totals when no scoring estimate exists and still records moneyline', () => {
    const game = nflGame({
      home: scoringTeam('KC', '12-4', { avgPointsLast10: null, avgPointsAllowedLast10: null }),
      away: scoringTeam('DEN', '4-12', { avgPointsLast10: null, avgPointsAllowedLast10: null }),
    })
    const selection = nflSelection(game, [h2h, totals])
    const shadow = inspectGameLineShadowSnapshot({
      game,
      edge: { modelRun: NFL_SELECTION_MODEL_VERSION, payload: selection },
      oddsRows: [h2h, totals],
      now: NOW,
    })
    expect(shadow.picks.some((pick) => pick.type === 'moneyline')).toBe(true)
    expect(shadow.picks.some((pick) => pick.type === 'total')).toBe(false)
    expect(shadow.skips.map((skip) => skip.reason)).toContain(GAME_LINE_SKIP_REASONS.MISSING_TOTALS_ESTIMATE)
  })

  test('skips NFL totals as no_odds when the market quote is missing', () => {
    const game = nflGame()
    const selection = nflSelection(game, [h2h])
    const shadow = inspectGameLineShadowSnapshot({
      game,
      edge: { modelRun: NFL_SELECTION_MODEL_VERSION, payload: selection },
      oddsRows: [h2h],
      now: NOW,
    })
    expect(shadow.picks.some((pick) => pick.type === 'moneyline')).toBe(true)
    expect(shadow.skips.map((skip) => skip.reason)).toContain(GAME_LINE_SKIP_REASONS.NO_ODDS)
    expect(shadow.skips.find((skip) => skip.reason === GAME_LINE_SKIP_REASONS.NO_ODDS).market).toBe('total')
  })

  test('leaves MLB unpublished', () => {
    const shadow = inspectGameLineShadowSnapshot({
      game: { id: 'g-mlb-1', sport: 'mlb', date: FUTURE, status: 'scheduled', home: { abbr: 'NYY' }, away: { abbr: 'BOS' } },
      edge: { modelRun: 'v0.2.0', edgeMlHome: 0.08 },
      oddsRows: [h2h],
      now: NOW,
    })
    expect(shadow.picks).toEqual([])
    expect(shadow.skips[0].reason).toBe(GAME_LINE_SKIP_REASONS.UNPUBLISHED)
  })

  test('prop ids are one per game/market/model version so re-runs do not duplicate', () => {
    const a = gameLineShadowPropId({
      gameId: 'g-nfl-1',
      type: 'moneyline',
      pick: 'KC',
      modelVersion: 'nfl-selection-v1.0.1',
    })
    const b = gameLineShadowPropId({
      gameId: 'g-nfl-1',
      type: 'moneyline',
      pick: 'DEN',
      modelVersion: 'nfl-selection-v1.0.1',
    })
    const later = gameLineShadowPropId({
      gameId: 'g-nfl-1',
      type: 'moneyline',
      pick: 'KC',
      modelVersion: 'nfl-selection-v1.1.0',
    })
    expect(a).toBe(b)
    expect(a).toBe('gl-shadow-g-nfl-1-moneyline-nfl-selection-v1.0.1')
    expect(later).toBe('gl-shadow-g-nfl-1-moneyline-nfl-selection-v1.1.0')
  })

  test('reuses a pending legacy NHL gl- id for the same game, market, and model', () => {
    const line = {
      gameId: 'g-nhl-1',
      sport: 'nhl',
      type: 'total',
      modelVersion: 'nhl-gd-v0.2.0',
    }
    const legacy = {
      id: 'pv-old',
      propId: 'gl-g-nhl-1-total-over-6.5',
      gameIdRef: 'g-nhl-1',
      sport: 'nhl',
      source: 'game_line',
      propType: 'total',
      status: 'pending',
      notes: 'cohort:sides_totals | cohort:shadow-published',
    }
    expect(isReusableShadowGameLineRow(legacy, line)).toBe(true)
    expect(isReusableShadowGameLineRow({ ...legacy, status: 'completed' }, line)).toBe(false)
    expect(isReusableShadowGameLineRow({ ...legacy, propType: 'moneyline' }, line)).toBe(false)
    expect(isReusableShadowGameLineRow({
      ...legacy,
      notes: 'cohort:sides_totals | cohort:shadow-published | model:nhl-gd-v0.1.0',
    }, line)).toBe(false)
    expect(isReusableShadowGameLineRow({
      ...legacy,
      sport: 'nfl',
      notes: 'cohort:sides_totals',
    }, { ...line, sport: 'nfl' })).toBe(false)
  })

  test('keeps one pending total and marks the opposite-side gl- row as extra', () => {
    const line = {
      gameId: 'g-nhl-1',
      sport: 'nhl',
      type: 'total',
      pick: 'under',
      modelVersion: 'nhl-gd-v0.2.0',
    }
    const over = {
      id: 'pv-over',
      propId: 'gl-g-nhl-1-total-over-6.5',
      gameIdRef: 'g-nhl-1',
      sport: 'nhl',
      source: 'game_line',
      propType: 'total',
      prediction: 'over',
      status: 'pending',
      notes: 'cohort:sides_totals | cohort:shadow-published',
    }
    const under = {
      ...over,
      id: 'pv-under',
      propId: 'gl-g-nhl-1-total-under-6.5',
      prediction: 'under',
    }
    const chosen = chooseShadowGameLineSurvivor([over, under], line)
    expect(chosen.survivor.id).toBe('pv-under')
    expect(chosen.extras.map((row) => row.id)).toEqual(['pv-over'])
    const voided = duplicateShadowGameLineVoidPatch(over, 'gl-shadow-g-nhl-1-total-nhl-gd-v0.2.0')
    expect(voided.result).toBe('void')
    expect(voided.status).toBe('manual_closed')
    expect(voided.notes).toMatch(/Duplicate game-line shadow/)
    expect(voided.notes).toMatch(/cohort:shadow-published/)
    expect(isReportableShadowGameLineRecord({
      ...over,
      ...voided,
    })).toBe(false)
  })

  test('voided extras without a shadow tag still stay off public archive', () => {
    const untagged = {
      id: 'pv-over',
      sport: 'nhl',
      source: 'game_line',
      propType: 'total',
      prediction: 'over',
      status: 'pending',
      notes: 'cohort:sides_totals',
    }
    const voided = duplicateShadowGameLineVoidPatch(
      untagged,
      'gl-shadow-g-nhl-1-total-nhl-gd-v0.2.0',
    )
    const row = { ...untagged, ...voided }
    expect(voided.notes).toMatch(SHADOW_PUBLISHED_COHORT_TAG)
    expect(voided.notes).not.toMatch(/auto-saved/)
    expect(isPrivateShadowPublished(row)).toBe(true)
    expect(filterPublicArchiveRows([row])).toEqual([])
    expect(isReportableShadowGameLineRecord(row)).toBe(false)
  })
})

describe('shadow notes and public exclusion', () => {
  test('notes carry the private shadow tag, model version, and heuristic marker', () => {
    const notes = gameLineShadowPersistNotes(null, {
      modelVersion: 'nfl-selection-v1.0.1',
      marketFairProb: 0.5123,
      totalsHeuristic: true,
    })
    expect(notes).toMatch(SIDES_TOTALS_COHORT_TAG)
    expect(notes).toMatch(SHADOW_PUBLISHED_COHORT_TAG)
    expect(notes).toMatch(/model:nfl-selection-v1.0.1/)
    expect(notes).toMatch(GAME_LINE_TOTALS_HEURISTIC_TAG)
    expect(notes).not.toMatch(/auto-saved/)
    expect(modelVersionFromNotes(notes)).toBe('nfl-selection-v1.0.1')
    expect(notes).not.toMatch(NFL_REGULAR_SEASON_FINALS_NOTES_TAG)
  })

  test('re-persist keeps model: and marketProb: instead of replacing notes', () => {
    const existing = 'cohort:sides_totals | cohort:shadow-published | model:nhl-gd-v0.2.0 | marketProb:0.5234'
    const notes = gameLineShadowPersistNotes(existing, {
      modelVersion: 'nhl-gd-v0.2.0',
      marketFairProb: 0.5234,
      entryBook: 'FanDuel',
      priceHome: -150,
      priceAway: 130,
    })
    expect(notes).toMatch(/model:nhl-gd-v0.2.0/)
    expect(notes).toMatch(/marketProb:0.5234/)
    expect(notes).toMatch(/priceHome:-150/)
    expect(notes).toMatch(/priceAway:130/)
    expect(notes).toMatch(/entryBook:FanDuel/)
  })

  test('grade notes append without dropping model: or marketProb:', () => {
    const existing = 'cohort:sides_totals | cohort:shadow-published | model:nhl-gd-v0.2.0 | marketProb:0.5234 | priceHome:-150 | priceAway:130'
    const graded = withAppendedCohortTag(
      withAppendedCohortTag(existing, SIDES_TOTALS_COHORT_TAG),
      'graded from final score',
    )
    expect(graded).toMatch(/model:nhl-gd-v0.2.0/)
    expect(graded).toMatch(/marketProb:0.5234/)
    expect(graded).toMatch(/priceHome:-150/)
    expect(graded).toMatch(/graded from final score/)
  })

  test('consensus quote is used instead of the most recently written book', () => {
    const game = nhlGame()
    const edge = {
      modelRun: 'nhl-gd-v0.2.0',
      payload: {
        rawModelProb: 0.58,
        home: { gfPerGame: 3.1, gaPerGame: 2.4, gamesPlayed: 20, shrunkGd: 0.4 },
        away: { gfPerGame: 2.6, gaPerGame: 3.0, gamesPlayed: 20, shrunkGd: -0.2 },
      },
    }
    const ts = '2025-12-15T17:00:00.000Z'
    const picks = inspectGameLineShadowSnapshot({
      game,
      edge,
      oddsRows: [
        {
          id: 'odd-dk',
          gameId: 'g-nhl-1',
          book: 'DraftKings',
          market: 'h2h',
          priceHome: -200,
          priceAway: 170,
          ts,
          quotedAt: ts,
        },
        {
          id: 'odd-fd',
          gameId: 'g-nhl-1',
          book: 'FanDuel',
          market: 'h2h',
          priceHome: -110,
          priceAway: -110,
          ts,
          quotedAt: ts,
        },
        {
          id: 'odd-tot',
          gameId: 'g-nhl-1',
          book: 'FanDuel',
          market: 'totals',
          total: 6.5,
          priceHome: -110,
          priceAway: -110,
          ts,
          quotedAt: ts,
        },
      ],
      now: NOW,
    }).picks
    const ml = picks.find((pick) => pick.type === 'moneyline')
    expect(ml.entryBook).toBe('FanDuel')
    expect(ml.priceHome).toBe(-110)
    expect(ml.priceAway).toBe(-110)
    expect(ml.bookmaker).toBe('FanDuel')
    expect(ml.entryMedianOdds).toBe(-110)
    expect(ml.entryOppMedianOdds).toBe(-110)
    expect(ml.entryLadderNumBooks).toBe(2)
    expect(ml.entryLadderCapturedAt).toBe(ts)
  })

  test('new NFL v1.1.0 notes carry the regular-season-finals feature tag', () => {
    const notes = gameLineShadowPersistNotes(null, {
      sport: 'nfl',
      modelVersion: NFL_SELECTION_MODEL_VERSION,
      regularSeasonFinals: true,
    })
    expect(notes).toMatch(NFL_REGULAR_SEASON_FINALS_NOTES_TAG)
    expect(nflV110ShadowFeatureGroup({
      sport: 'nfl',
      notes,
      modelRun: NFL_SELECTION_MODEL_VERSION,
    })).toBe('regular-season-finals')
  })

  test('v1.1.0 Team-row evaluations without a rebuild do not get the clean tag', () => {
    expect(shouldTagNflRegularSeasonFinals({
      sport: 'nfl',
      modelVersion: NFL_SELECTION_MODEL_VERSION,
    })).toBe(false)
    expect(shouldTagNflRegularSeasonFinals({
      sport: 'nfl',
      modelVersion: NFL_SELECTION_MODEL_VERSION,
      regularSeasonFinals: false,
    })).toBe(false)
    const notes = gameLineShadowPersistNotes(null, {
      sport: 'nfl',
      modelVersion: NFL_SELECTION_MODEL_VERSION,
    })
    expect(notes).not.toMatch(NFL_REGULAR_SEASON_FINALS_NOTES_TAG)
    expect(nflV110ShadowFeatureGroup({
      sport: 'nfl',
      notes,
      modelRun: NFL_SELECTION_MODEL_VERSION,
    })).toBe(NFL_PRE_RS_FILTER_FEATURE)
  })

  test('untagged v1.1.0 shadow rows are a pre-regular-season-filter group', () => {
    const mixed = {
      sport: 'nfl',
      source: 'game_line',
      propType: 'moneyline',
      prediction: 'KC',
      status: 'completed',
      result: 'correct',
      odds: -110,
      edge: 0.02,
      notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG} | model:${NFL_SELECTION_MODEL_VERSION}`,
    }
    const tagged = {
      ...mixed,
      id: 'new-row',
      notes: gameLineShadowPersistNotes(null, {
        sport: 'nfl',
        modelVersion: NFL_SELECTION_MODEL_VERSION,
        regularSeasonFinals: true,
      }),
    }
    const v101 = {
      ...mixed,
      notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG} | model:nfl-selection-v1.0.1`,
    }
    expect(nflV110ShadowFeatureGroup(mixed)).toBe(NFL_PRE_RS_FILTER_FEATURE)
    const grouped = groupGameLineShadowPicks([mixed, tagged, v101])
    expect(grouped.get('nfl:moneyline:pre-regular-season-filter')).toHaveLength(1)
    expect(grouped.get('nfl:moneyline').map((row) => row.notes)).toEqual(
      expect.arrayContaining([tagged.notes, v101.notes]),
    )
    expect(grouped.get('nfl:moneyline')).toHaveLength(2)
    expect(planNflV110PreRsFilterRetag([{ ...mixed, id: 'old-1' }])).toEqual([
      expect.objectContaining({
        id: 'old-1',
        nextNotes: expect.stringContaining('features:pre-regular-season-filter'),
      }),
    ])
    expect(planNflV110PreRsFilterRetag([tagged])).toEqual([])
  })

  test('public Published, archive, and sides/totals filters drop shadow NFL game lines', () => {
    const row = {
      sport: 'nfl',
      source: 'game_line',
      propType: 'moneyline',
      prediction: 'KC',
      status: 'completed',
      result: 'correct',
      odds: -110,
      edge: 0.012,
      notes: gameLineShadowPersistNotes(null, { modelVersion: 'nfl-selection-v1.0.1' }),
    }
    expect(isShadowGameLineRecord(row)).toBe(true)
    expect(isPrivateShadowPublished(row)).toBe(true)
    expect(isPublishedPick(row)).toBe(false)
    expect(isSidesTotalsPick(row)).toBe(false)
    expect(isPublicGameLine(row)).toBe(false)
    expect(filterPublicArchiveRows([row])).toEqual([])
    expect(withoutPrivateShadowPublished([row])).toEqual([])
    expect(summarizeSidesTotals([row]).graded).toBe(0)
    expect(isSidesTotalsPick(row, { includeShadow: true, sports: ['nfl'] })).toBe(true)
    expect(summarizeSidesTotals([row], { includeShadow: true, sports: ['nfl'] }).graded).toBe(1)
  })

  test('grades a shadow moneyline from the final score without touching the tag', () => {
    const row = {
      source: 'game_line',
      propType: 'moneyline',
      prediction: 'KC',
      notes: gameLineShadowPersistNotes(null, { modelVersion: 'nfl-selection-v1.0.1' }),
    }
    const outcome = gradeGameLineFromScores(row, {
      homeScore: 27,
      awayScore: 20,
      home: { abbr: 'KC' },
      away: { abbr: 'DEN' },
    })
    expect(outcome).toEqual({ result: 'correct', actualValue: 27 })
    expect(row.notes).toMatch(SHADOW_PUBLISHED_COHORT_TAG)
  })
})

describe('same-line close attach from ClosingOdds', () => {
  test('matches consensus same-line totals and home moneyline prices', () => {
    const game = { id: 'g-nfl-1', home: { abbr: 'KC' }, away: { abbr: 'DEN' } }
    const totalPick = {
      gameIdRef: 'g-nfl-1',
      propType: 'total',
      prediction: 'over',
      threshold: 44.5,
      odds: -110,
    }
    const mlPick = {
      gameIdRef: 'g-nfl-1',
      propType: 'moneyline',
      prediction: 'KC',
      threshold: 0,
      odds: -110,
    }
    const rows = [
      {
        id: 'clvclose:g-nfl-1|fanduel|totals',
        game_id: 'g-nfl-1',
        book: 'FanDuel',
        market: 'totals',
        price_home: -105,
        price_away: -115,
        total: 44.5,
      },
      {
        id: 'clvclose:g-nfl-1|draftkings|totals',
        game_id: 'g-nfl-1',
        book: 'DraftKings',
        market: 'totals',
        price_home: -110,
        price_away: -110,
        total: 44.5,
      },
      {
        id: 'clvclose:g-nfl-1|fanduel|h2h',
        game_id: 'g-nfl-1',
        book: 'FanDuel',
        market: 'h2h',
        price_home: -120,
        price_away: 100,
      },
      {
        id: 'clvclose:g-nfl-1|betmgm|totals',
        game_id: 'g-nfl-1',
        book: 'BetMGM',
        market: 'totals',
        price_home: -110,
        price_away: -110,
        total: 47.5,
      },
    ]
    const totalClose = matchShadowGameLineClosingOdds(totalPick, rows, game)
    expect(totalClose.sameLine).toBe(true)
    expect(totalClose.threshold).toBe(44.5)
    expect(totalClose.odds).toBe(-115)
    expect(matchShadowGameLineClosingOdds({ ...totalPick, threshold: 47.5 }, rows, game).odds).toBe(-110)
    expect(matchShadowGameLineClosingOdds(mlPick, rows, game).odds).toBe(-120)
    expect(matchShadowGameLineClosingOdds({ ...totalPick, threshold: 41.5 }, rows, game)).toBeNull()
    const nearest = matchShadowGameLineClosingOdds(
      { ...totalPick, threshold: 41.5 },
      rows,
      game,
      { allowNearest: true },
    )
    expect(nearest).toMatchObject({
      matchKind: 'nearest_line',
      sameLine: false,
      threshold: 44.5,
      odds: -115,
    })
  })

  test('dry-run attach does not write', async () => {
    const updates = []
    const supabase = {
      from(table) {
        updates.push(table)
        throw new Error('dry-run must not write')
      },
    }
    const attached = await attachShadowGameLineCloses({
      supabase,
      picks: [{
        id: 'pv-1',
        gameIdRef: 'g-nfl-1',
        source: 'game_line',
        propType: 'total',
        prediction: 'over',
        threshold: 44.5,
        odds: -110,
        notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG}`,
      }],
      closingOddsRows: [{
        id: 'clvclose:g-nfl-1|fd|totals',
        game_id: 'g-nfl-1',
        book: 'FanDuel',
        market: 'totals',
        price_home: -110,
        price_away: -105,
        total: 44.5,
      }],
      games: [{ id: 'g-nfl-1', home: { abbr: 'KC' }, away: { abbr: 'DEN' } }],
      apply: false,
      log: { log() {}, error() {} },
    })
    expect(attached).toHaveLength(1)
    expect(attached[0].dryRun).toBe(true)
    expect(attached[0].closeOdds).toBe(-105)
    expect(attached[0].closeOppositeOdds).toBe(-110)
    expect(attached[0].closeMatchKind).toBe('same_line')
    expect(updates).toEqual([])
  })

  test('attach leaves a moved total empty until allowNearest is on', async () => {
    const pick = {
      id: 'pv-moved',
      gameIdRef: 'g-nfl-1',
      source: 'game_line',
      propType: 'total',
      prediction: 'over',
      threshold: 41.5,
      odds: -110,
      notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG}`,
    }
    const rows = [{
      id: 'clvclose:g-nfl-1|fd|totals',
      game_id: 'g-nfl-1',
      book: 'FanDuel',
      market: 'totals',
      price_home: -110,
      price_away: -105,
      total: 44.5,
    }]
    const games = [{ id: 'g-nfl-1', home: { abbr: 'KC' }, away: { abbr: 'DEN' } }]
    const exact = await attachShadowGameLineCloses({
      supabase: { from() { throw new Error('exact miss must not write') } },
      picks: [pick],
      closingOddsRows: rows,
      games,
      apply: false,
      log: { log() {}, error() {} },
    })
    expect(exact).toEqual([])
    const nearest = await attachShadowGameLineCloses({
      supabase: { from() { throw new Error('dry-run must not write') } },
      picks: [pick],
      closingOddsRows: rows,
      games,
      apply: false,
      allowNearest: true,
      log: { log() {}, error() {} },
    })
    expect(nearest).toHaveLength(1)
    expect(nearest[0].closeMatchKind).toBe('nearest_line')
    expect(nearest[0].closeLine).toBe(44.5)
    expect(nearest[0].closeOdds).toBe(-105)
  })

  test('near-start token needs game status + T−10 window before stamping nearest', async () => {
    const pick = {
      id: 'pv-near',
      gameIdRef: 'g-nfl-1',
      source: 'game_line',
      propType: 'total',
      prediction: 'over',
      threshold: 41.5,
      odds: -110,
      notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG}`,
    }
    const rows = [{
      id: 'clvclose:g-nfl-1|fd|totals',
      game_id: 'g-nfl-1',
      book: 'FanDuel',
      market: 'totals',
      price_home: -110,
      price_away: -105,
      total: 44.5,
    }]
    const now = new Date('2026-07-15T22:00:00.000Z')
    const run = (game) => attachShadowGameLineCloses({
      supabase: { from() { throw new Error('dry-run must not write') } },
      picks: [pick],
      closingOddsRows: rows,
      games: [game],
      now,
      apply: false,
      allowNearest: CLOSE_CAPTURE_PASS_NEAR_START,
      log: { log() {}, error() {} },
    })
    const teams = { home: { abbr: 'KC' }, away: { abbr: 'DEN' } }
    expect(await run({
      id: 'g-nfl-1',
      date: '2026-07-15T22:08:00.000Z',
      ...teams,
    })).toEqual([])
    expect(await run({
      id: 'g-nfl-1',
      date: '2026-07-15T22:08:00.000Z',
      status: 'in_progress',
      ...teams,
    })).toEqual([])
    expect(await run({
      id: 'g-nfl-1',
      date: '2026-07-15T22:30:00.000Z',
      status: 'scheduled',
      ...teams,
    })).toEqual([])
    const nearStart = await run({
      id: 'g-nfl-1',
      date: '2026-07-15T22:08:00.000Z',
      status: 'scheduled',
      ...teams,
    })
    expect(nearStart).toHaveLength(1)
    expect(nearStart[0].closeMatchKind).toBe('nearest_line')
    expect(nearStart[0].closeLine).toBe(44.5)
  })
})

describe('recorder skip details and report grouping', () => {
  test('prints per-game skip lines after the skip counts', () => {
    const summary = emptyGameLineRecorderSummary('nfl')
    summary.activeGames = 1
    summary.edgesRead = 1
    bumpGameLineSkip(summary, GAME_LINE_SKIP_REASONS.MISSING_TOTALS_ESTIMATE, 1, {
      gameId: 'g-nfl-1',
      market: 'total',
      modelVersion: 'nfl-selection-v1.0.1',
    })
    const text = formatGameLineRecorderSection(summary)
    expect(text).toMatch(/skips: missing_totals_estimate=1/)
    expect(text).toMatch(/skip g-nfl-1 total missing_totals_estimate nfl-selection-v1.0.1/)
  })

  test('report groups W-L-P, ROI, and same-line CLV per sport and market', () => {
    const rows = [
      {
        sport: 'nfl',
        source: 'game_line',
        propType: 'moneyline',
        prediction: 'KC',
        status: 'completed',
        result: 'correct',
        odds: 100,
        edge: 0.02,
        notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG} | model:nfl-selection-v1.0.1`,
        closeOdds: 120,
        closeLine: 0,
      },
      {
        sport: 'nfl',
        source: 'game_line',
        propType: 'moneyline',
        prediction: 'DEN',
        status: 'completed',
        result: 'incorrect',
        odds: -110,
        edge: 0.01,
        notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG} | model:nfl-selection-v1.0.1`,
        closeOdds: -105,
        closeLine: 0,
      },
      {
        sport: 'nhl',
        source: 'game_line',
        propType: 'total',
        prediction: 'over',
        status: 'completed',
        result: 'push',
        odds: -110,
        edge: 0.03,
        notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG} | model:nhl-gd-v0.2.0`,
        closeOdds: -110,
        closeLine: 6.5,
        threshold: 6.5,
      },
    ]
    const grouped = groupGameLineShadowPicks(rows)
    expect(GAME_LINE_SHADOW_SPORTS).toEqual(['nfl', 'nhl'])
    expect(grouped.get('nfl:moneyline')).toHaveLength(2)
    expect(grouped.get('nfl:total')).toHaveLength(0)
    expect(grouped.get('nhl:total')).toHaveLength(1)
    const nflMl = summarizeGameLineShadowGroup(grouped.get('nfl:moneyline'), 'nfl')
    expect(nflMl.record.correct).toBe(1)
    expect(nflMl.record.incorrect).toBe(1)
    expect(nflMl.record.record).toBe('1–1')
    expect(nflMl.clv.sameLine).toBe(2)
    const formatted = formatGameLineShadowGroup({
      sport: 'nfl',
      market: 'moneyline',
      record: nflMl.record,
      clv: nflMl.clv,
      versions: nflMl.versions,
    })
    expect(formatted.header).toBe('NFL moneyline')
    expect(formatted.n).toMatch(/n: 2/)
    expect(formatted.models).toMatch(/nfl-selection-v1.0.1/)
  })

  test('read-only report groups private rows and never writes', async () => {
    const lines = []
    const writes = []
    const rows = [
      {
        sport: 'nfl',
        source: 'game_line',
        propType: 'moneyline',
        prediction: 'KC',
        status: 'completed',
        result: 'correct',
        odds: 100,
        edge: 0.02,
        notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG} | model:nfl-selection-v1.0.1`,
        closeOdds: 120,
        closeLine: 0,
      },
      {
        sport: 'nhl',
        source: 'game_line',
        propType: 'total',
        prediction: 'over',
        status: 'completed',
        result: 'incorrect',
        odds: -110,
        edge: 0.03,
        notes: `${SIDES_TOTALS_COHORT_TAG} | ${SHADOW_PUBLISHED_COHORT_TAG} | model:nhl-gd-v0.2.0`,
        closeOdds: -105,
        closeLine: 6.5,
        threshold: 6.5,
      },
    ]
    const result = await runReportGameLineShadow({
      createClient: () => ({
        from(table) {
          return {
            select() {
              const terminal = Promise.resolve({ data: rows, error: null })
              const query = {
                eq() { return query },
                in() { return query },
                ilike() { return query },
                order() { return query },
                range() { return terminal },
              }
              return query
            },
            update() {
              writes.push(table)
              throw new Error('report must not write')
            },
            insert() {
              writes.push(table)
              throw new Error('report must not write')
            },
          }
        },
      }),
      log: {
        log: (...args) => lines.push(args.join(' ')),
        error: (...args) => lines.push(args.join(' ')),
      },
    })
    expect(result.exitCode).toBe(0)
    expect(result.picks).toHaveLength(2)
    expect(result.groups['nfl:moneyline'].n).toBe(1)
    expect(result.groups['nhl:total'].n).toBe(1)
    expect(writes).toEqual([])
    expect(lines.join('\n')).toMatch(/GAME-LINE SHADOW/)
    expect(lines.join('\n')).toMatch(/NFL moneyline/)
    expect(lines.join('\n')).toMatch(/NHL total/)
    expect(lines.join('\n')).toMatch(/Does not write/)
  })
})

describe('loadShadowGameLineClosingOdds', () => {
  test('pages past the PostgREST cap instead of one unpaginated select', async () => {
    const ranges = []
    const pageSize = 1000
    const rows = Array.from({ length: pageSize + 3 }, (_, i) => ({
      id: `clvclose:g-nhl-1|fd|h2h|${i}`,
      game_id: 'g-nhl-1',
      book: 'FanDuel',
      market: 'h2h',
      price_home: -110,
      price_away: -110,
    }))
    const loaded = await loadShadowGameLineClosingOdds({
      from() {
        return {
          select() {
            const query = {
              in() { return query },
              order() { return query },
              range(from, to) {
                ranges.push([from, to])
                return Promise.resolve({ data: rows.slice(from, to + 1), error: null })
              },
            }
            return query
          },
        }
      },
    }, ['g-nhl-1'])
    expect(loaded.error).toBeNull()
    expect(loaded.rows).toHaveLength(pageSize + 3)
    expect(ranges[0]).toEqual([0, 999])
    expect(ranges[1]).toEqual([1000, 1999])
  })
})

describe('NFL v1.1.0 pre-regular-season-filter dry-run', () => {
  test('operations script refuses --apply and does not call The Odds API', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const src = readFileSync(join(process.cwd(), 'operations/preview-nfl-v110-pre-rs-filter.mjs'), 'utf8')
    expect(src).toMatch(/Dry-run only/)
    expect(src).toMatch(/Refusing --apply/)
    expect(src).not.toMatch(/the-odds-api|ODDS_API_KEY/)
    const { runPreviewNflV110PreRsFilter } = await import('../../operations/preview-nfl-v110-pre-rs-filter.mjs')
    const errors = []
    const result = await runPreviewNflV110PreRsFilter({
      argv: ['--apply'],
      log: { log() {}, error: (...args) => errors.push(args.join(' ')) },
      loadRows: async () => [{ id: 'should-not-load' }],
    })
    expect(result.exitCode).toBe(2)
    expect(result.wrote).toBe(false)
    expect(result.planned).toEqual([])
    expect(errors.join(' ')).toMatch(/Dry-run only/)
  })
})
