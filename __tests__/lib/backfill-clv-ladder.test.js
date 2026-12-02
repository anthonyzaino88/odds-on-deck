import {
  formatBackfillClvLadderCounts,
  parseBackfillClvLadderArgs,
  runBackfillClvLadder,
} from '../../scripts/backfill-clv-ladder.js'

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
})
