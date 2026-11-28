import {
  formatAttachGameLineClosesCounts,
  parseAttachGameLineClosesArgs,
  runAttachGameLineCloses,
} from '../../scripts/attach-game-line-closes.js'
import { SHADOW_PUBLISHED_COHORT_TAG } from '../../lib/published-picks.js'

function memoryLog() {
  const lines = []
  return {
    lines,
    log: (...args) => lines.push(args.join(' ')),
    error: (...args) => lines.push(args.join(' ')),
  }
}

describe('attach-game-line-closes', () => {
  test('defaults to dry-run and --apply is opt-in', () => {
    expect(parseAttachGameLineClosesArgs([]).apply).toBe(false)
    expect(parseAttachGameLineClosesArgs(['--apply']).apply).toBe(true)
  })

  test('dry-run prints counts only and does not write', async () => {
    const log = memoryLog()
    const writes = []
    const result = await runAttachGameLineCloses({
      argv: [],
      createClient: () => ({
        from(table) {
          if (table === 'PropValidation') {
            return {
              select() {
                const terminal = Promise.resolve({
                  data: [{
                    id: 'pv-1',
                    gameIdRef: 'g-nhl-1',
                    source: 'game_line',
                    propType: 'total',
                    prediction: 'over',
                    threshold: 6.5,
                    odds: -110,
                    notes: `cohort:sides_totals | ${SHADOW_PUBLISHED_COHORT_TAG}`,
                    closeOdds: null,
                    closeLine: null,
                    closeCapturedAt: null,
                  }],
                  error: null,
                })
                const query = {
                  eq() { return query },
                  in() { return query },
                  order() { return query },
                  range() { return terminal },
                  update(payload) {
                    writes.push(payload)
                    throw new Error('dry-run must not write')
                  },
                }
                return query
              },
            }
          }
          if (table === 'Game') {
            return {
              select() {
                const terminal = Promise.resolve({
                  data: [{ id: 'g-nhl-1', sport: 'nhl', home: { abbr: 'ANA' }, away: { abbr: 'NSH' } }],
                  error: null,
                })
                const query = {
                  in() { return query },
                  order() { return query },
                  range() { return terminal },
                }
                return query
              },
            }
          }
          return {
            select() {
              const terminal = Promise.resolve({
                data: [{
                  id: 'clvclose:g-nhl-1|fd|totals',
                  game_id: 'g-nhl-1',
                  book: 'FanDuel',
                  market: 'totals',
                  price_home: -110,
                  price_away: -105,
                  total: 6.5,
                }],
                error: null,
              })
              const query = {
                in() { return query },
                then(onFulfilled, onRejected) {
                  return terminal.then(onFulfilled, onRejected)
                },
              }
              return query
            },
          }
        },
      }),
      log,
    })
    expect(result.exitCode).toBe(0)
    expect(result.counts.matched).toBe(1)
    expect(result.counts.written).toBe(0)
    expect(writes).toEqual([])
    expect(log.lines.join('\n')).toMatch(/DRY-RUN/)
    expect(log.lines.join('\n')).toMatch(/matched=1/)
    expect(log.lines.join('\n')).not.toMatch(/dry-run close pv-1/)
  })

  test('count formatter stays one line', () => {
    const line = formatAttachGameLineClosesCounts({
      apply: false,
      candidates: 4,
      alreadyClosed: 2,
      matched: 3,
      unmatched: 1,
      written: 0,
    })
    expect(line).toBe(
      'game-line close attach DRY-RUN candidates=4 alreadyClosed=2 matched=3 unmatched=1 written=0',
    )
  })
})
