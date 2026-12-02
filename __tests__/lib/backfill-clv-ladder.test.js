import {
  formatBackfillClvLadderCounts,
  parseBackfillClvLadderArgs,
  runBackfillClvLadder,
} from '../../scripts/backfill-clv-ladder.js'
import { GAME_LINE_SOURCE } from '../../lib/game-lines.js'

function thenable(result) {
  const chain = {}
  const passthrough = () => chain
  chain.select = passthrough
  chain.eq = passthrough
  chain.in = passthrough
  chain.is = passthrough
  chain.order = passthrough
  chain.range = jest.fn(async () => result)
  chain.update = jest.fn(() => chain)
  chain.then = (onFulfilled, onRejected) => Promise.resolve(result).then(onFulfilled, onRejected)
  return chain
}

describe('backfill-clv-ladder', () => {
  test('defaults to dry-run and requires --apply to write', () => {
    expect(parseBackfillClvLadderArgs([])).toMatchObject({ apply: false })
    expect(parseBackfillClvLadderArgs(['--apply'])).toMatchObject({ apply: true })
    expect(formatBackfillClvLadderCounts({
      apply: false,
      candidates: 2,
      wouldWrite: 1,
      written: 0,
      skippedNoOpposite: 1,
    })).toMatch(/DRY-RUN/)
  })

  test('does not write when the database is missing', async () => {
    const lines = []
    const result = await runBackfillClvLadder({
      argv: ['--apply'],
      createClient() {
        throw new Error('no db')
      },
      log: { log: (...args) => lines.push(args.join(' ')), error() {} },
    })
    expect(result.counts.written).toBe(0)
    expect(result.counts.apply).toBe(true)
    expect(lines.join('\n')).toMatch(/forward-only|No database/)
  })

  test('does not stamp nearest_line onto an existing exact close', async () => {
    const updates = []
    const pick = {
      id: 'pv-gl-1',
      source: GAME_LINE_SOURCE,
      propType: 'total',
      prediction: 'over',
      threshold: 41.5,
      gameIdRef: 'g-nfl-1',
      closeOdds: -110,
      closeLine: 41.5,
      closeOppositeOdds: null,
    }
    const from = jest.fn((table) => {
      if (table === 'PropValidation') {
        const chain = thenable({ data: [pick], error: null })
        chain.update = jest.fn((body) => {
          updates.push(body)
          return thenable({ data: [pick], error: null })
        })
        return chain
      }
      if (table === 'Game') {
        return thenable({
          data: [{ id: 'g-nfl-1', date: '2026-11-20T18:00:00.000Z', home: { abbr: 'KC' }, away: { abbr: 'DEN' } }],
          error: null,
        })
      }
      if (table === 'ClosingOdds') {
        return thenable({
          data: [{
            id: 'clvclose:g-nfl-1|fd|totals',
            game_id: 'g-nfl-1',
            book: 'FanDuel',
            market: 'totals',
            price_home: -110,
            price_away: -105,
            total: 44.5,
          }],
          error: null,
        })
      }
      return thenable({ data: [], error: null })
    })
    const result = await runBackfillClvLadder({
      argv: ['--apply'],
      createClient: () => ({ from }),
      log: { log() {}, error() {} },
    })
    expect(result.counts.wouldWrite).toBe(0)
    expect(result.counts.written).toBe(0)
    expect(updates).toEqual([])
  })
})
