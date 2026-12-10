#!/usr/bin/env node
/**
 * Stand-in for `node` when testing scripts/ops/scheduled-close-capture.ps1.
 * Argv matches a real capture: scripts/capture-published-closes.js --flags...
 * Never prints secrets. Never talks to a database or The Odds API.
 */
const args = process.argv.slice(2)
const apply = args.includes('--apply')
const planned = Number(process.env.STUB_PLANNED_CALLS || 4)
const applyCalls = Number(process.env.STUB_APPLY_CALLS || 2)

process.stdout.write(`Odds API HTTP calls this run: ${planned}\n`)
process.stdout.write('CLOSE_CAPTURE_STATUS=ok\n')
process.stdout.write('CLOSE_CAPTURE_CAPTURED=0 CLOSE_CAPTURE_SKIPPED_BUDGET=0 CLOSE_CAPTURE_SKIPPED_QUIET=0 CLOSE_CAPTURE_SKIPPED_WINDOW=0 CLOSE_CAPTURE_CREDITS=0\n')
process.stdout.write('  game-line STUB proposed=0 inserted=0 skipped=0 failed=0\n')
process.stdout.write('CLOSE_CAPTURE_ALERTS missing_games=0 missing_markets=0 budget_skips=0 partial=0\n')
process.stdout.write('CREDITS_USED=0\n')
process.stdout.write(`CALLS_USED=${apply ? applyCalls : 0}\n`)
process.exit(0)
