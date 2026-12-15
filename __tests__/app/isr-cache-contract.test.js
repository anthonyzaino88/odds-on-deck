const { readFileSync } = require('fs')
const { join } = require('path')

const read = (rel) => readFileSync(join(process.cwd(), rel), 'utf8')

describe('public pages can be ISR without leaking private tracks', () => {
  test('home and sport hubs are ISR, not force-dynamic', () => {
    for (const file of ['app/page.js', 'app/mlb/page.js', 'app/nfl/page.js', 'app/nhl/page.js']) {
      const src = read(file)
      expect(src).toMatch(/export const revalidate = 300/)
      expect(src).not.toMatch(/force-dynamic/)
      expect(src).not.toMatch(/force-no-store/)
    }
    expect(read('app/dfs/page.js')).not.toMatch(/force-dynamic/)
  })

  test('validation stays dynamic because it reads searchParams filters', () => {
    const src = read('app/validation/page.js')
    expect(src).toMatch(/export const dynamic = 'force-dynamic'/)
    expect(src).toMatch(/searchParams/)
    expect(src).toMatch(/live: true/)
    expect(src).not.toMatch(/fetchCache = 'force-no-store'/)
    expect(src).not.toMatch(/export const revalidate = 0/)
    expect(read('lib/validation.js')).toMatch(/options\.live \? supabase : supabasePublic/)
  })

  test('public SSR client is tagged ISR fetch, admin stays no-store', () => {
    const supabase = read('lib/supabase.js')
    const admin = read('lib/supabase-admin.js')
    expect(supabase).toMatch(/supabasePublic as supabase/)
    expect(admin).toMatch(/noStoreFetch/)
    expect(admin).toMatch(/publicCachedFetch/)
    expect(admin).toMatch(/export const supabasePublic/)
    expect(read('lib/public-cache.js')).toMatch(/PUBLIC_CACHE_TAG = 'public-data'/)
  })

  test('homepage board still excludes shadow published and unpublished game lines', () => {
    const hook = read('lib/homepage-hook.js')
    expect(hook).toMatch(/applyShadowPublishedNotesExclusion/)
    expect(hook).toMatch(/selectTodaysBoardRows/)
    expect(hook).toMatch(/generateGameLines/)
    expect(hook).toMatch(/PUBLIC_CACHE_TAG/)
  })

  test('game pages still hide unpublished moneyline/total model edges', () => {
    const page = read('app/game/[id]/page.js')
    expect(page).toMatch(/isPublishedGameLineSport/)
    expect(page).toMatch(/showModelEdges=\{isPublishedGameLineSport\(game\.sport\)\}/)
  })

  test('on-demand refresh is secret-protected and always drops public-data', () => {
    const route = read('app/api/revalidate/route.js')
    const cache = read('lib/public-cache.js')
    expect(route).toMatch(/REVALIDATE_SECRET/)
    expect(route).toMatch(/timingSafeEqual/)
    expect(route).toMatch(/status: 503/)
    expect(route).toMatch(/status: 401/)
    expect(route).toMatch(/revalidateTag\(tag\)/)
    expect(route).toMatch(/unique\(\[PUBLIC_CACHE_TAG, \.\.\.tags\]\)/)
    expect(cache).toMatch(/PUBLIC_REVALIDATE_PATHS/)
    expect(cache).toMatch(/Vercel-Cache-Tag/)
    expect(read('package.json')).toMatch(/"revalidate:site": "node scripts\/revalidate-site\.js"/)
    expect(read('package.json')).not.toMatch(/REVALIDATE_SECRET/)
    expect(read('lib/notify-public-cache.js')).toMatch(/Authorization: `Bearer \$\{secret\}`/)
    expect(read('lib/notify-public-cache.js')).not.toMatch(/log\.(log|warn|error)\?\.\([^)]*\$\{secret\}/)
    expect(read('scripts/revalidate-site.js')).not.toMatch(/\$\{secret\}/)
    expect(read('scripts/revalidate-site.js')).toMatch(/notifyPublicCacheRefresh/)
    expect(read('scripts/revalidate-site.js')).toMatch(/strict: true/)
  })

  test('public GET APIs send the CDN tag the refresh deletes', () => {
    for (const file of ['app/api/games/today/route.js', 'app/api/picks/route.js', 'app/api/props/route.js']) {
      expect(read(file)).toMatch(/publicCacheHeaders\(\)/)
    }
    expect(read('lib/public-cache.js')).toMatch(/VERCEL_CACHE_TAG_HEADER/)
    expect(read('lib/public-cache.js')).toMatch(/PUBLIC_CACHE_TAG/)
  })

  test('persist and score jobs refresh after a public write and ignore refresh failures', () => {
    const jobs = [
      'scripts/fetch-live-odds.js',
      'scripts/record-published-props.js',
      'scripts/record-featured-parlays.js',
      'scripts/record-mlb-window-props.js',
      'scripts/record-game-lines.js',
      'scripts/calculate-game-edges.js',
      'scripts/update-scores-safely.js',
      'operations/update-scores-safely.js',
    ]
    for (const file of jobs) {
      const src = read(file)
      expect(src).toMatch(/notifyPublicCacheRefresh/)
      expect(src).toMatch(/changed:/)
    }
    expect(read('scripts/fetch-live-odds.js')).toMatch(/if \(!dryRun\)/)
    expect(read('scripts/record-mlb-window-props.js')).toMatch(/\} finally \{/)
    expect(read('scripts/record-game-lines.js')).toMatch(/saved\.graded\?\.length/)
    expect(read('lib/validation.js')).toMatch(/saved\.graded = graded/)
    expect(read('lib/notify-public-cache.js')).toMatch(/json\.success !== true/)
    expect(read('lib/notify-public-cache.js')).toMatch(/redirect: 'manual'/)
    expect(read('lib/notify-public-cache.js')).toMatch(/if \(strict\) throw error/)
  })

  test('sitemap is ISR, drops /dfs, and caps recent games', () => {
    const sitemap = read('app/sitemap.js')
    expect(sitemap).toMatch(/export const revalidate = 300/)
    expect(sitemap).not.toMatch(/\$\{SITE_URL\}\/dfs/)
    expect(sitemap).toMatch(/listSitemapGames/)
    expect(read('app/robots.js')).toMatch(/\/dfs/)
    expect(read('lib/public-cache.js')).toMatch(/SITEMAP_GAME_DAYS = 14/)
    expect(read('lib/public-cache.js')).toMatch(/GAME_STATIC_PARAMS_LIMIT = 40/)
  })
})
