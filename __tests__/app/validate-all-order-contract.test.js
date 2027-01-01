import { readFileSync } from 'fs'
import { join } from 'path'

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8')

describe('validate:all grades props before parlays', () => {
  test('npm script runs player-prop validation then auto-validate parlays', () => {
    const pkg = JSON.parse(read('package.json'))
    expect(pkg.scripts.validate).toBe('node scripts/validate-pending-props.js')
    expect(pkg.scripts['validate:parlays']).toBe('node scripts/auto-validate-parlays.js')
    expect(pkg.scripts['validate:all']).toBe(
      'node scripts/run-validation-check.js && node scripts/auto-validate-parlays.js'
    )
    expect(pkg.scripts['regrade:featured']).toBe(
      'node scripts/auto-validate-parlays.js --regrade'
    )

    const check = read('scripts/run-validation-check.js')
    expect(check).toMatch(/validate-pending-props\.js/)

    const all = pkg.scripts['validate:all']
    expect(all.indexOf('run-validation-check.js')).toBeGreaterThanOrEqual(0)
    expect(all.indexOf('run-validation-check.js')).toBeLessThan(all.indexOf('auto-validate-parlays.js'))
  })

  test('auto-validate never assumes 0 on pending PropValidation', () => {
    const src = read('scripts/auto-validate-parlays.js')
    expect(src).not.toMatch(/assumed 0/)
    expect(src).not.toMatch(/canAssumeFinished/)
    expect(src).not.toMatch(/actualValue = 0\n\s+outcome = gradeOverUnder\(0/)
    expect(src).toMatch(/gradeFeaturedParlayFromValidations/)
    expect(src).toMatch(/gradePropLegFromValidation/)
    expect(src).toMatch(/--regrade/)
    expect(src).toMatch(/Pending prop validation \(no numeric actual\)/)
    expect(src).toMatch(/ensurePrismaClient\(\)/)
    expect(src).not.toMatch(/ensurePrismaClient\(\{\s*warnOnly/)
  })

  test('ops docs state props-then-parlays and the local regrade command', () => {
    const featured = read('docs/featured-parlay-track.md')
    const ops = read('operations/README.md')
    expect(featured).toMatch(/player props first/)
    expect(featured).toMatch(/npm run regrade:featured/)
    expect(featured).toMatch(/Do not treat .+pending.+ as actual 0/)
    expect(ops).toMatch(/Props first/)
    expect(ops).toMatch(/npm run regrade:featured/)
  })

  test('validate-pending-props does not count a failed grade write as success', () => {
    const src = read('scripts/validate-pending-props.js')
    expect(src).toMatch(/if \(write\?\.error\)/)
    expect(src).toMatch(/errors\+\+/)
    expect(src).toMatch(/Write failed for/)
  })

  test('validate-pending-props skips source=game_line and does not treat date-is-past as final', () => {
    const src = read('scripts/validate-pending-props.js')
    expect(src).toMatch(/planPlayerStatValidation/)
    expect(src).toMatch(/recorded_after_final/)
    expect(src).not.toMatch(/gameDate < yesterday/)
    expect(src).toMatch(/voidPropValidationPatch/)
    expect(src).toMatch(/planPlayerAppearanceGrade/)
    expect(src).toMatch(/lookupMLBStat/)
    expect(src).toMatch(/DNP/)
    expect(src).toMatch(/shouldArchiveBoxScore/)
    expect(src).toMatch(/boxScoreArchiveRows/)
    expect(src).toMatch(/gradePendingGameLines/)
    expect(src).toMatch(/withPreservedCohortNotes/)
    expect(src).toMatch(/createNhlLookupCache/)
    expect(src).toMatch(/createNflLookupCache/)
    expect(src).toMatch(/NHL_FETCH_DELAY_MS/)
    expect(src).toMatch(/NFL_FETCH_DELAY_MS/)
    expect(src).toMatch(/onPersistentRateLimit/)
    expect(src).toMatch(/isOpsWriteQuietPeriod/)
    expect(src).toMatch(/isNhlFetchError/)
    expect(src).toMatch(/isNflFetchError/)
    expect(src).toMatch(/if \(sport === 'nfl' && isNflFetchError\(nflLookup\)\) \{[\s\S]*?continue/)
    expect(src).toMatch(/leaving pending/)
    expect(src).toMatch(/PropValidation has no playerId\/team columns/)
    expect(src).toMatch(/unique exact name/)
    expect(src).toMatch(/Refuse writes during ops quiet window/)
  })

  test('gradePendingGameLines pages in id order instead of a 200-row cap', () => {
    const src = read('lib/validation.js')
    expect(src).toMatch(/isLegacyNhlModelRecord/)
    expect(src).toMatch(/Leave legacy NHL game_line rows pending/)
    expect(src).toMatch(/id, status, date, homeScore, awayScore, sport/)
    expect(src).toMatch(/fetchPendingGameLines/)
    expect(src).toMatch(/paginateSupabaseSelect/)
    expect(src).toMatch(/GAME_LINE_PENDING_PAGE_SIZE/)
    expect(src).toMatch(/order\(GAME_LINE_PENDING_ORDER.column/)
    expect(src).not.toMatch(/\.limit\(200\)/)
  })

  test('DNP repair script is dry-run by default and uses the script secret client', () => {
    const pkg = JSON.parse(read('package.json'))
    expect(pkg.scripts['repair:dnp']).toBe('node scripts/repair-dnp-grades.js')
    expect(pkg.scripts['restore:dnp']).toBe('node scripts/restore-dnp-grades.js')
    const src = read('scripts/repair-dnp-grades.js')
    expect(src).toMatch(/createScriptSupabaseClient/)
    expect(src).not.toMatch(/from '@supabase\/supabase-js'/)
    expect(src).toMatch(/DRY-RUN/)
    expect(src).toMatch(/--apply/)
    expect(src).toMatch(/JSON backup/)
    expect(src).toMatch(/not-in-box/)
    const restore = read('scripts/restore-dnp-grades.js')
    expect(restore).toMatch(/createScriptSupabaseClient/)
    expect(restore).not.toMatch(/from '@supabase\/supabase-js'/)
    expect(restore).toMatch(/DRY-RUN/)
    expect(restore).toMatch(/--apply/)
  })

  test('unplayed-grade report requires a secret key for --apply', () => {
    const src = read('scripts/report-unplayed-game-grades.js')
    expect(src).toMatch(/requireUnplayedGradeApplyKey/)
    expect(src).toMatch(/paginateSupabaseSelect/)
    expect(src).toMatch(/chunkIds/)
    expect(src).toMatch(/applyUnplayedGradeRepairs/)
    expect(src).toMatch(/applyGameDateScope/)
    expect(src).toMatch(/loadUnplayedValidations/)
    expect(src).toMatch(/from\('ParlayLeg'\)/)
    const lib = read('lib/unplayed-game-grades.js')
    expect(lib).toMatch(/from\('PropValidation'\)/)
    expect(lib).toMatch(/UNPLAYED_PROP_SELECT/)
    expect(lib).toMatch(/\bnotes\b/)
  })

  test('auto-validate-parlays refuses postponed/cancelled Game rows', () => {
    const src = read('scripts/auto-validate-parlays.js')
    expect(src).toMatch(/gradeMoneylineFromGame/)
    expect(src).toMatch(/gradeTotalFromGame/)
    expect(src).toMatch(/shouldVoidFromGame/)
    expect(src).toMatch(/isEspnCompetitionGradeable/)
    expect(src).toMatch(/attachSettledParlayOdds/)
    expect(src).toMatch(/isNumericFeaturedActual/)
    expect(src).toMatch(/planGameLineSettlement/)
    expect(src).toMatch(/applyFeaturedHoldTimeout/)
    expect(src).not.toMatch(/state === 'post'/)
  })

  test('auto-validate-parlays does not log a checkmark on lost legs', () => {
    const src = read('scripts/auto-validate-parlays.js')
    expect(src).toMatch(/function gradeLogIcon/)
    expect(src).toMatch(/case 'won': return '✅'/)
    expect(src).toMatch(/case 'lost': return '❌'/)
    expect(src).toMatch(/gradeLogIcon\(legOutcome\.outcome\)/)
    expect(src).toMatch(/gradeLogIcon\(outcome\)/)
    expect(src).not.toMatch(/console\.log\(`    ✅ \$\{teamAbbrev\} ML: \$\{outcome\}/)
    expect(src).not.toMatch(/console\.log\(`    ✅ Game \$\{String\(side\)/)
    expect(src).not.toMatch(/console\.log\(`    ✅ \$\{leg\.playerName\} \$\{leg\.propType\}: \$\{outcome\}/)
    expect(src).not.toMatch(/console\.log\(`    ✅ \$\{leg\.playerName\} \$\{leg\.propType\}: \$\{legOutcome\.outcome\}/)
  })
})
