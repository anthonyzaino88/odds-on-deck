/**
 * Homepage above-the-fold data. Proof numbers come from the same
 * getPublishedPicksStats() path as /validation. Board selection is
 * Published / Pile B only via selectTodaysBoardRows() — never pad with
 * juice favorites or Editor's fill. Digests must reuse that selector.
 *
 * Results are cached briefly so a cold Published-archive scan cannot sit
 * on the homepage critical path for every request. Cohort math is unchanged.
 */
import { unstable_cache } from 'next/cache'
import { PUBLIC_CACHE_TAG, PUBLIC_CACHE_TAGS, PAGE_REVALIDATE_SECONDS } from './public-cache.js'
import { isSupabaseAdminConfigured, supabase } from './supabase.js'
import { getPublishedPicksStats, getSidesTotalsStats } from './validation.js'
import { generateGameLines } from './picks.js'
import {
  PUBLISHED_SOURCE,
  PUBLISHED_SPORTS,
  PUBLISHED_STATS_PREFILTER,
  applyShadowPublishedNotesExclusion,
  omitStalePropCacheRows,
  getEtCalendarDayRange,
  pickWhyChip,
  selectLastNightPublished,
  selectTodaysBoardRows,
  summarizeYesterdayPublished,
  todaysBoardSlateState,
} from './published-picks.js'
import { formatAmericanOdds, unitsFromResult } from './odds-units.js'
import { applyPublicPropFreshness, omitUnfreshPublicPropRows } from './live-odds-landing.js'
import { isCancelledGameStatus } from './game-grade-eligibility.js'
import {
  isMissingLineShopQuoteColumnError,
  withPublicShopFields,
} from './line-shopping.js'

const PROP_SELECT_BASE = [
  'propId',
  'gameId',
  'playerName',
  'team',
  'type',
  'pick',
  'threshold',
  'odds',
  'probability',
  'edge',
  'qualityScore',
  'numBooks',
  'sport',
  'bookmaker',
  'gameTime',
  'reasoning',
  'fetchedAt',
  'isStale',
]
const PROP_SELECT = [...PROP_SELECT_BASE, 'quotes', 'quoteUpdatedAt'].join(', ')
const PROP_SELECT_NO_QUOTES = PROP_SELECT_BASE.join(', ')

function emptyBoard() {
  return {
    rows: [],
    nextSlateAt: null,
    lastNight: [],
    slate: 'empty',
    cohort: 'published',
    shopLoadError: false,
  }
}

function parseGameTime(value) {
  if (!value) return null
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value
  }
  const raw = String(value)
  const iso = raw.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(raw) ? raw : `${raw}Z`
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

function formatSlateLock(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null
  const formatted = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
  return `${formatted} ET`
}

function marketLabel(record) {
  const raw = record?.type || record?.propType || ''
  return String(raw).replace(/_/g, ' ').trim()
}

function pickLabel(record) {
  return String(record?.pick || record?.prediction || '').trim()
}

function edgePercent(record) {
  const edge = Number(record?.edge)
  return Number.isFinite(edge) ? edge * 100 : null
}

function mapBoardRow({ prop, source }) {
  const edge = edgePercent(prop)
  const why = pickWhyChip(prop)

  return {
    key: [prop.propId, prop.gameId, prop.playerName, prop.type, prop.pick, prop.threshold]
      .filter((part) => part != null && part !== '')
      .join('|'),
    source,
    playerName: prop.playerName || 'Player',
    sport: String(prop.sport || '').toLowerCase(),
    market: marketLabel(prop),
    pick: pickLabel(prop),
    line: prop.threshold,
    odds: formatAmericanOdds(prop.odds),
    edge,
    why,
    href: prop.gameId ? `/game/${prop.gameId}` : null,
    bestBook: prop.bestBook || null,
    numBooks: typeof prop.numBooks === 'number' && prop.numBooks > 0 ? prop.numBooks : null,
    consensusAmerican: Number.isFinite(Number(prop.consensusAmerican))
      ? Number(prop.consensusAmerican)
      : null,
    staleQuotes: Boolean(prop.staleQuotes),
  }
}

function mapLastNightRow(record) {
  const result = String(record.result || '').toLowerCase()
  let resultLabel = 'Graded'
  if (result === 'correct' || result === 'win' || result === 'won' || result === 'hit') {
    resultLabel = 'Won'
  } else if (result === 'incorrect' || result === 'loss' || result === 'lost' || result === 'lose') {
    resultLabel = 'Lost'
  } else if (result === 'push' || result === 'pushed' || result === 'void') {
    resultLabel = 'Push'
  }

  const units = unitsFromResult(record.odds, record.result)
  const unitsLabel = `${units >= 0 ? '+' : ''}${units.toFixed(2)}u`

  return {
    key: record.id || record.propId || [record.playerName, record.propType, record.threshold].join('|'),
    playerName: record.playerName || 'Player',
    sport: String(record.sport || '').toLowerCase(),
    market: marketLabel(record),
    pick: pickLabel(record),
    line: record.threshold,
    result: resultLabel,
    units: unitsLabel,
    href: record.gameIdRef ? `/game/${record.gameIdRef}` : null,
  }
}

function earliestUpcoming(times) {
  const now = Date.now()
  const upcoming = times
    .map(parseGameTime)
    .filter((date) => date && date.getTime() > now)
    .sort((a, b) => a.getTime() - b.getTime())
  return upcoming[0] || null
}

function upcomingPublishedPropsQuery(select) {
  const now = new Date().toISOString()
  return applyPublicPropFreshness(supabase
    .from('PlayerPropCache')
    .select(select)
    .in('sport', PUBLISHED_SPORTS)
    .eq('isStale', false)
    .gte('expiresAt', now)
    .gt('gameTime', now)
    .gt('edge', PUBLISHED_STATS_PREFILTER.edgeGreaterThan)
    .gte('qualityScore', PUBLISHED_STATS_PREFILTER.minQuality)
    .order('edge', { ascending: false })
    .limit(200), now)
}

export async function fetchUpcomingPublishedProps() {
  if (!isSupabaseAdminConfigured()) return { props: [], shopLoadError: false }
  let { data, error } = await upcomingPublishedPropsQuery(PROP_SELECT)
  if (error && isMissingLineShopQuoteColumnError(error)) {
    ;({ data, error } = await upcomingPublishedPropsQuery(PROP_SELECT_NO_QUOTES))
  }
  if (error) {
    console.warn('homepage-hook: failed to load upcoming props', error.message || error)
    return { props: [], shopLoadError: true }
  }
  return { props: omitUnfreshPublicPropRows(omitStalePropCacheRows(data), new Date()), shopLoadError: false }
}

async function fetchRecentGradedPublishedRecords() {
  if (!isSupabaseAdminConfigured()) return []
  // Wider completedAt window: same-night grades AND next-morning validate:all.
  // Slate membership is decided later via publishedSlateInstant / gameDate.
  const { start } = getEtCalendarDayRange(-2)
  const { end } = getEtCalendarDayRange(0)
  const { data, error } = await applyShadowPublishedNotesExclusion(
    supabase
      .from('PropValidation')
      .select('*')
      .eq('status', 'completed')
      .eq('source', PUBLISHED_SOURCE)
      .in('sport', PUBLISHED_SPORTS)
      .gte('completedAt', start.toISOString())
      .lt('completedAt', end.toISOString()),
  )
    .order('completedAt', { ascending: false })
    .limit(500)

  if (error) {
    console.error('homepage-hook: failed to load recent published', error)
    return []
  }
  return data || []
}

async function fetchLastNightPublished() {
  const dated = await attachGameDates(await fetchRecentGradedPublishedRecords())
  return selectLastNightPublished(dated)
}

async function attachGameDates(records) {
  const rows = Array.isArray(records) ? records : []
  const ids = [...new Set(rows.map((row) => row.gameIdRef).filter(Boolean))]
  if (!isSupabaseAdminConfigured() || ids.length === 0) return rows

  const { data: games, error } = await supabase
    .from('Game')
    .select('id, date')
    .in('id', ids)

  if (error || !games) {
    if (error) console.error('homepage-hook: failed to load game dates', error)
    return rows
  }

  const dates = Object.fromEntries(games.map((game) => [game.id, game.date]))
  return rows.map((row) => (
    dates[row.gameIdRef] ? { ...row, gameDate: dates[row.gameIdRef] } : row
  ))
}

async function fetchYesterdayPublishedRecords() {
  return attachGameDates(await fetchRecentGradedPublishedRecords())
}

async function fetchNextSlateTime(propTimes) {
  const fromProps = earliestUpcoming(propTimes)
  if (fromProps) return fromProps
  if (!isSupabaseAdminConfigured()) return null

  const now = new Date().toISOString()
  const { data, error } = await supabase
    .from('Game')
    .select('date, sport, status')
    .in('sport', PUBLISHED_SPORTS)
    .gte('date', now)
    .order('date', { ascending: true })
    .limit(20)

  if (error || !data) return null
  return earliestUpcoming(
    data.filter((game) => !isCancelledGameStatus(game.status)).map((game) => game.date),
  )
}

async function loadHomepageBoard() {
  try {
    const [{ props, shopLoadError }, lastNightRecords] = await Promise.all([
      fetchUpcomingPublishedProps(),
      fetchLastNightPublished(),
    ])
    // Homepage render is read-only. PropValidation writes live on
    // fetch-live-odds and `npm run record:published`.

    const selected = selectTodaysBoardRows({
      publishedEligible: props,
    })
    const rows = selected.map((row) => mapBoardRow({
      prop: withPublicShopFields(row.prop, row.prop),
      source: row.source,
    }))

    const nextSlate = await fetchNextSlateTime(props.map((prop) => prop.gameTime))

    return {
      rows,
      nextSlateAt: formatSlateLock(nextSlate),
      lastNight: lastNightRecords.map(mapLastNightRow),
      slate: todaysBoardSlateState(rows.length),
      cohort: 'published',
      shopLoadError,
    }
  } catch (error) {
    console.error('homepage-hook: board failed', error)
    return { ...emptyBoard(), shopLoadError: true }
  }
}

async function loadHomepageProofStats() {
  // Do not catch here: unstable_cache would persist an empty "sample 0"
  // card for the revalidate window after a transient query error.
  const [stats, yesterdayRecords] = await Promise.all([
    getPublishedPicksStats({ throwOnError: true }),
    fetchYesterdayPublishedRecords(),
  ])
  return {
    stats,
    yesterday: summarizeYesterdayPublished(yesterdayRecords),
  }
}

const HOMEPAGE_CACHE_SECONDS = PAGE_REVALIDATE_SECONDS.home
const HOMEPAGE_CACHE_OPTS = {
  revalidate: HOMEPAGE_CACHE_SECONDS,
  tags: [PUBLIC_CACHE_TAG, PUBLIC_CACHE_TAGS.home],
}

export const getHomepageBoard = unstable_cache(
  loadHomepageBoard,
  ['homepage-board-published-only'],
  HOMEPAGE_CACHE_OPTS,
)

export const getHomepageProofStats = unstable_cache(
  loadHomepageProofStats,
  ['homepage-proof-stats'],
  HOMEPAGE_CACHE_OPTS,
)

async function loadHomepageGameLines() {
  try {
    const lines = await generateGameLines()
    const summary = await getSidesTotalsStats()
    return {
      lines,
      summary,
      slate: todaysBoardSlateState(lines.length),
    }
  } catch (error) {
    console.error('homepage-hook: sides & totals failed', error)
    return {
      lines: [],
      summary: null,
      slate: 'empty',
    }
  }
}

export const getHomepageGameLines = unstable_cache(
  loadHomepageGameLines,
  ['homepage-sides-totals'],
  HOMEPAGE_CACHE_OPTS,
)
