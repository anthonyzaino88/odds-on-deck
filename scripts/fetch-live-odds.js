#!/usr/bin/env node

/**
 * ODDS FETCHER - Efficient local script to fetch odds data from The Odds API
 * 
 * PURPOSE: Fetch odds/props once daily and cache in database
 * FREQUENCY: Run 1-2x per day (morning before games)
 * API BUDGET: ~500 requests/month (free tier) = 16/day available
 * 
 * USAGE:
 *   node scripts/fetch-live-odds.js nfl --date 2025-11-02 --dry-run
 *   node scripts/fetch-live-odds.js mlb
 *   node scripts/fetch-live-odds.js all
 *   node scripts/fetch-live-odds.js --game GB_at_LAR_2026-11-25
 *   node scripts/fetch-live-odds.js --event <oddsApiEventId> nfl
 * 
 * FLAGS:
 *   --dry-run      Print the plan; no DB writes and no paid Odds API calls
 *   --date         Specific date to fetch (YYYY-MM-DD)
 *   --cache-fresh  Ignore cache, force fresh fetch from API
 *   --game         Fetch game lines + player props for one Game.id
 *   --event        Same, keyed by The Odds API event id
 *   --help         Print usage (no env / DB required)
 *
 * --game / --event use the event-odds endpoint (not the sport-wide feed),
 * count against the credit budget, apply the injury/roster guard, and do
 * not refetch other games. Prefer this over scripts/fetch-odds-for-game.js.
 */

import { createScriptSupabaseClient } from '../lib/supabase-script-client.js'
import { notifyPublicCacheRefresh } from '../lib/notify-public-cache.js'
import { config } from 'dotenv'
import {
  eventCommenceMs,
  MAP_EVENT_GAME_SELECT,
  oddsInsertFailedForMissingCommenceTime,
  gamesEligibleForPropSave,
  propSaveDecision,
  oddsInsertPayload,
  insertOddsRowResolvingSchema,
  msSinceEtMidnight,
  nflAdjacentPropsTtlMs,
  propCacheExpiresAt,
  propsCacheMaxAgeMs,
  resolveTeamNameFallback,
  resolvePropLanding,
  oddsEventSlateBounds,
  oddsTeamsMatch,
  matchOddsApiEventToGame,
  formatUnmappedOddsEventLine,
  summarizeUnmappedOddsReasons,
  isOddsCacheFresh,
  spreadPointFromOddsApiOutcomes,
  oddsApiEventOddsEndpoint,
  normalizeOddsApiEventPayload,
  parseLiveOddsArgs,
  LIVE_ODDS_USAGE,
  planSingleGameOddsCalls,
  buildEventIdToGameMap,
  pickSharedEventGame,
  pickMappedOddsGame,
  syncExclusiveEventMapping,
  pickFinishedGameRedirect,
  finishedGameRedirectTeamPairs,
  FINISHED_GAME_REDIRECT_STATUSES,
} from '../lib/live-odds-landing.js'
import { formatEtDateKey } from '../lib/todays-games.js'
import { parseStoredGameDate } from '../lib/score-updater.js'
import {
  bookmakerQuoteTimeIso,
  oddsTableHasQuotedAt,
} from '../lib/odds-quote-time.js'
import {
  createOddsApiBudget,
  estimateCreditsFromOddsEndpoint,
  fetchOddsApiJson,
  formatOddsBudgetStatus,
  runOddsQuotaProbe,
  sanitizeOddsApiError,
  sanitizedErrorMessage,
} from '../lib/odds-api-budget.js'
import { applyEventRemap, claimExclusiveOddsEventId, planEventRemap, shouldCheckPropsCache } from '../lib/odds-event-remap.js'
import { isCancelledGameStatus } from '../lib/game-grade-eligibility.js'

// Game ids whose oddsApiEventId changed during this run (new map, reclaim,
// re-map). Their cached props belong to a different event, so the props
// cache is bypassed for them.
const CHANGED_MAPPING_GAME_IDS = new Set()
import { calculateQualityScore } from '../lib/quality-score.js'
import { isJuiceTrap, attachNumBooks } from '../lib/juice-traps.js'
import {
  isPublishedEligibleProp,
  isPublicPropSport,
  canonicalPlayerPropCacheId,
  loadPublishedEligibleForAutoSave,
  selectAutoSaveValidationProps,
  skipAutoSaveAfterPublishedPrefetchError,
} from '../lib/published-picks.js'
import { paginateSupabaseSelect } from '../lib/unplayed-game-grades.js'
import { applyInjuryAvailability, loadInjurySnapshot } from '../lib/injury-availability.js'
import {
  buildLineShoppingEdges,
  withLineShopQuoteFields,
  writePlayerPropCacheRows,
} from '../lib/line-shopping.js'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

// Helper to generate unique IDs
function generateId() {
  return crypto.randomBytes(12).toString('base64url')
}

const cli = parseLiveOddsArgs(process.argv.slice(2))
if (cli.help) {
  console.log(LIVE_ODDS_USAGE)
  process.exit(0)
}
if (cli.flagError) {
  console.error(`❌ ${cli.flagError}`)
  console.error(LIVE_ODDS_USAGE)
  process.exit(1)
}

config({ path: '.env.local' })

// Use secret key for write operations (bypasses RLS)
const supabase = createScriptSupabaseClient()

let oddsHasCommenceTime = null
async function oddsTableHasCommenceTime() {
  if (oddsHasCommenceTime != null) return oddsHasCommenceTime
  const { error } = await supabase.from('Odds').select('commence_time').limit(1)
  if (error && oddsInsertFailedForMissingCommenceTime(error)) {
    oddsHasCommenceTime = false
    return false
  }
  oddsHasCommenceTime = !error
  return oddsHasCommenceTime
}

// ============================================================================
// CONFIGURATION
// ============================================================================

const ODDS_API_KEY = process.env.ODDS_API_KEY
const RATE_LIMIT_DELAY = 1000  // 1 second between API calls
let oddsBudget = null

function getOddsBudget() {
  if (!oddsBudget) {
    oddsBudget = createOddsApiBudget({
      env: process.env,
      log: console,
      apiKey: ODDS_API_KEY,
      purpose: 'fetch',
    })
  }
  return oddsBudget
}
const CACHE_DURATION = {
  MONEYLINE: 60 * 60 * 1000,      // 1 hour
  SPREADS: 60 * 60 * 1000,        // 1 hour
  PROPS: 24 * 60 * 60 * 1000      // 24 hours
}

const SPORTS = {
  nfl: { id: 'americanfootball_nfl', type: 'football' },
  mlb: { id: 'baseball_mlb', type: 'baseball' },
  nhl: { id: 'icehockey_nhl', type: 'hockey' }
}

const NFL_PROP_MARKETS = [
  'player_pass_yds', 'player_pass_tds',
  'player_rush_yds', 'player_receptions', 'player_reception_yds'
]

const MLB_PROP_MARKETS = [
  'batter_hits', 'batter_home_runs', 'pitcher_strikeouts',
  'pitcher_walks', 'batter_singles', 'batter_doubles',
  'batter_total_bases', 'batter_runs_scored', 'batter_stolen_bases',
  'pitcher_outs'
]

const NHL_PROP_MARKETS = [
  'player_goals', 'player_goal_scorer_anytime',
  'player_points', 'player_assists',
  'player_shots_on_goal', 'player_blocked_shots'
]

function propMarketsForSport(sport) {
  if (sport === 'nfl') return NFL_PROP_MARKETS
  if (sport === 'mlb') return MLB_PROP_MARKETS
  if (sport === 'nhl') return NHL_PROP_MARKETS
  return []
}

// ============================================================================
// TEAM NAME MATCHING (ESPN ↔ The Odds API)
// ============================================================================

function matchTeams(espnHome, espnAway, oddsHome, oddsAway, sport) {
  return oddsTeamsMatch(espnHome, espnAway, oddsHome, oddsAway, sport)
}

// Helper function to find game by team names (for fallback lookup)
async function findGameByTeamNames(oddsHome, oddsAway, sport, date, eventId) {
  try {
    const bounds = oddsEventSlateBounds({ sport, date })
    const { data: games } = await supabase
      .from('Game')
      .select('id, oddsApiEventId, home:Team!Game_homeId_fkey(name, abbr), away:Team!Game_awayId_fkey(name, abbr)')
      .eq('sport', sport)
      .gte('date', bounds.startIso)
      .lte('date', bounds.endIso)

    const matches = (games || []).filter((game) => {
      const homeName = (game.home?.abbr || game.home?.name || '').trim()
      const awayName = (game.away?.abbr || game.away?.name || '').trim()
      return matchTeams(homeName, awayName, oddsHome, oddsAway, sport)
    })
    return resolveTeamNameFallback(matches, [], eventId)
  } catch (error) {
    console.warn(`Error in findGameByTeamNames: ${error.message}`)
    return null
  }
}

function parseArguments(argv = process.argv.slice(2)) {
  return parseLiveOddsArgs(argv)
}

// ============================================================================
// API UTILITIES
// ============================================================================

let apiCallsToday = 0

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function callOddsAPI(endpoint) {
  const budget = getOddsBudget()
  const estimatedCredits = estimateCreditsFromOddsEndpoint(endpoint)
  if (!budget.allow(estimatedCredits)) {
    console.log(`  ⏸️  ${formatOddsBudgetStatus(budget.status())}`)
    return null
  }

  apiCallsToday++
  console.log(`  📡 API Call #${apiCallsToday}: ${endpoint}`)

  if (apiCallsToday > 1) {
    await sleep(RATE_LIMIT_DELAY)
  }

  const joiner = String(endpoint).includes('?') ? '&' : '?'
  const url = `https://api.the-odds-api.com${endpoint}${joiner}apiKey=${ODDS_API_KEY}`

  try {
    const result = await fetchOddsApiJson(url, {
      budget,
      estimatedCredits,
      log: console,
      apiKey: ODDS_API_KEY,
    })
    if (result.skipped) return null
    return result.data
  } catch (error) {
    const safe = sanitizeOddsApiError(error, ODDS_API_KEY)
    console.error(`  ❌ API Error: ${safe.message}`)
    throw safe
  }
}

// ============================================================================
// CACHE CHECKING
// ============================================================================

async function checkCache(table, where, maxAgeMs, ignoreCache = false, tsColumn = 'ts') {
  // If cache should be ignored, always return false (no cache)
  if (ignoreCache) {
    return false
  }
  
  try {
    const { data } = await supabase
      .from(table)
      .select(tsColumn)
      .match(where)
      .order(tsColumn, { ascending: false })
      .limit(1)
    
    if (data?.[0]) {
      if (isOddsCacheFresh(data[0][tsColumn], maxAgeMs)) {
        return true  // Cache is fresh (zone-less DB timestamps parsed as UTC)
      }
    }
  } catch (error) {
    console.error(`  ⚠️  Cache check error: ${error.message}`)
  }
  
  return false  // Cache is stale or doesn't exist
}

// ============================================================================
// ODDS DATA FETCHING
// ============================================================================

async function fetchGameOdds(sport, date, ignoreCache = false) {
  const sportConfig = SPORTS[sport]
  if (!sportConfig) {
    console.error(`❌ Unknown sport: ${sport}`)
    return []
  }
  
  console.log(`\n🎮 Fetching ${sport.toUpperCase()} odds for ${date}...`)
  
  try {
    // Check cache first (unless cache is being ignored)
    const isCached = await checkCache('Odds', 
      { market: 'h2h' }, 
      CACHE_DURATION.MONEYLINE,
      ignoreCache
    )
    
    if (isCached) {
      console.log(`  ✅ Cache hit for moneyline odds`)
      // Even if cached, we need games for props - query database for games with oddsApiEventId
      // Use ET-aware date boundaries: midnight ET = 4 AM UTC (EDT) or 5 AM UTC (EST)
      const dateStart = new Date(date + 'T04:00:00Z')
      const dateEnd = new Date(dateStart)
      dateEnd.setDate(dateEnd.getDate() + 1)
      
      // First check if there are ANY games for this date range
      const { data: allGames, error: allGamesError } = await supabase
        .from('Game')
        .select('id')
        .eq('sport', sport)
        .gte('date', dateStart.toISOString())
        .lte('date', dateEnd.toISOString())
      
      if (allGamesError) {
        console.log(`  ⚠️  Error querying games: ${allGamesError.message}`)
        return []
      }
      
      if (!allGames || allGames.length === 0) {
        console.log(`  ℹ️  No ${sport.toUpperCase()} games found in database for ${date} (±1 day)`)
        return []
      }
      
      console.log(`  📅 Found ${allGames.length} ${sport.toUpperCase()} games in date range`)
      
      // Now get games with event IDs (only scheduled/upcoming — skip final games)
      const { data: games, error } = await supabase
        .from('Game')
        .select('oddsApiEventId, homeId, awayId, id')
        .eq('sport', sport)
        .in('status', ['scheduled', 'pre-game', 'pre_game', 'warmup'])
        .gte('date', dateStart.toISOString())
        .lte('date', dateEnd.toISOString())
        .not('oddsApiEventId', 'is', null)
      
      if (error) {
        console.log(`  ⚠️  Error querying mapped games: ${error.message}`)
        return []
      }
      
      // Convert database games to Odds API format for props fetching
      const mappedGames = (games || []).map(game => ({
        id: game.oddsApiEventId,
        gameId: game.id,
        home_team: '', // Will be filled if needed
        away_team: ''
      }))
      
      if (mappedGames.length > 0) {
        console.log(`  📅 Found ${mappedGames.length} games with event IDs for props`)
        return mappedGames
      }
      
      // If games exist but aren't mapped, we can't fetch props without event IDs
      console.log(`  ⚠️  Found ${allGames.length} games but none are mapped to Odds API events`)
      console.log(`  💡 Tip: Run the script with --cache-fresh to fetch and map games`)
      return []
    }
    
    // Fetch from API
    const endpoint = `/v4/sports/${sportConfig.id}/odds`
    const params = `?regions=us&markets=h2h,spreads,totals&dateFormat=iso`
    
    const oddsData = await callOddsAPI(endpoint + params)
    if (!oddsData) {
      console.log(`  ⏸️  Game-odds fetch skipped (${formatOddsBudgetStatus(getOddsBudget().status())})`)
      return []
    }
    const games = Array.isArray(oddsData) ? oddsData : []
    
    console.log(`  ✅ Fetched ${games.length} games with odds`)
    
    return games
    
  } catch (error) {
    console.error(`  ❌ Error fetching game odds: ${sanitizedErrorMessage(error, ODDS_API_KEY)}`)
    return []
  }
}

async function mapAndSaveEventIds(oddsGames, sport, date) {
  console.log(`  🔗 Mapping ESPN games to Odds API events...`)
  
  // Load Game rows for this sport's mapping window (NFL: current Thu–Mon
  // week in ET, padded 1 day; MLB/NHL: ±3 / +4 ET days). Host-local
  // midnight math on YYYY-MM-DD drops Sunday/Monday NFL games on ET.
  const bounds = oddsEventSlateBounds({ sport, date })
  
  // Get ALL games in the expanded date range (mapped and unmapped) for matching
  // IMPORTANT: Also get games with same ESPN ID across different dates to handle duplicates
  let { data: dbGames, error: dbError } = await supabase
    .from('Game')
    .select(MAP_EVENT_GAME_SELECT)
    .eq('sport', sport)
    .gte('date', bounds.startIso)
    .lte('date', bounds.endIso)
  
  // Also check for games with the same ESPN IDs that might be on different dates (due to timezone)
  // This helps catch duplicates that weren't cleaned up
  if (dbGames && dbGames.length > 0) {
    const espnIds = [...new Set(dbGames.map(g => g.espnGameId).filter(Boolean))]
    if (espnIds.length > 0) {
      // Get all games with these ESPN IDs, even if outside the date range
      const { data: additionalGames } = await supabase
        .from('Game')
        .select(MAP_EVENT_GAME_SELECT)
        .eq('sport', sport)
        .in('espnGameId', espnIds)
      
      if (additionalGames) {
        // Merge, avoiding duplicates
        const existingIds = new Set(dbGames.map(g => g.id))
        additionalGames.forEach(g => {
          if (!existingIds.has(g.id)) {
            dbGames.push(g)
            existingIds.add(g.id)
          }
        })
      }
    }
  }
  
  if (dbError) {
    console.warn(`  ⚠️  Error querying games for mapping: ${dbError.message}`)
  }
  
  if (dbGames && dbGames.length > 0) {
    dbGames = dbGames.filter((g) => !isCancelledGameStatus(g.status))
    console.log(`  📅 Found ${dbGames.length} games in slate ${bounds.startKey} to ${bounds.endKey} ET`)
  }
  
  if (!dbGames || dbGames.length === 0) {
    console.log(`  ℹ️  No ${sport.toUpperCase()} games in database for slate ${bounds.startKey} to ${bounds.endKey} ET`)
    console.log(`  💡 Tip: Games may need to be fetched from ESPN API first`)
    return 0
  }
  
  // Filter to only unmapped games for mapping
  const unmappedGames = dbGames.filter(g => !g.oddsApiEventId)
  console.log(`  📊 Found ${dbGames.length} total games (${unmappedGames.length} unmapped, ${dbGames.length - unmappedGames.length} already mapped)`)
  
  let mapped = 0
  let unmapped = []
  let unmappedReasons = []
  let alreadyMappedCount = 0
  let remapped = 0
  // Event ids still offered by the Odds API. A row mapped to an id that is
  // no longer in the feed (re-issued event after a start-time change) may
  // be reclaimed by a feed event within the match window.
  const feedEventIds = new Set(oddsGames.map(g => g.id))
  const isReclaimable = (g) => Boolean(g?.oddsApiEventId) && !feedEventIds.has(g.oddsApiEventId)
  
  for (const oddsGame of oddsGames) {
    const mappedEventTime = eventCommenceMs(oddsGame.commence_time, date)
    // Closest start among rows that already hold this event — not DB order
    // and not prefer-non-final (that belongs to prop landing, not claim).
    const alreadyMapped = pickMappedOddsGame(dbGames, oddsGame.id, mappedEventTime)
    if (alreadyMapped) {
      const siblings = dbGames.filter(g => g.id !== alreadyMapped.id
        && matchTeams((g.home?.abbr || g.home?.name || '').trim(), (g.away?.abbr || g.away?.name || '').trim(),
          (oddsGame.home_team || '').trim(), (oddsGame.away_team || '').trim(), sport))
      const plan = planEventRemap({ mapped: alreadyMapped, siblings, eventTime: mappedEventTime, isReclaimable })
      const driftH = plan.driftMs != null ? (plan.driftMs / 3600000).toFixed(1) : '?'
      if (plan.action === 'remap') {
        const result = await applyEventRemap(supabase, { fromId: alreadyMapped.id, toId: plan.target.id, eventId: oddsGame.id })
        if (result.ok) {
          console.log(`    🔁 Re-mapped ${oddsGame.id.substring(0, 8)}... ${alreadyMapped.id} → ${plan.target.id} (start drift ${driftH}h)`)
          syncExclusiveEventMapping(dbGames, { keepId: plan.target.id, eventId: oddsGame.id })
          CHANGED_MAPPING_GAME_IDS.add(alreadyMapped.id)
          CHANGED_MAPPING_GAME_IDS.add(plan.target.id)
          for (const row of result.cleared || []) {
            if (row?.id) CHANGED_MAPPING_GAME_IDS.add(row.id)
          }
          remapped++
        } else if (result.state === 'both_mapped') {
          plan.target.oddsApiEventId = oddsGame.id
          CHANGED_MAPPING_GAME_IDS.add(alreadyMapped.id)
          CHANGED_MAPPING_GAME_IDS.add(plan.target.id)
        }
      } else {
        const claimed = await claimExclusiveOddsEventId(supabase, { gameId: alreadyMapped.id, eventId: oddsGame.id })
        if (claimed.ok) {
          const extras = (claimed.cleared || []).filter((row) => row?.id && row.id !== alreadyMapped.id)
          syncExclusiveEventMapping(dbGames, { keepId: alreadyMapped.id, eventId: oddsGame.id })
          if (extras.length > 0) {
            console.log(`    🧹 Cleared event ${oddsGame.id.substring(0, 8)}... from ${extras.length} other Game row(s); kept ${alreadyMapped.id}`)
            for (const row of extras) CHANGED_MAPPING_GAME_IDS.add(row.id)
          }
        } else if (claimed.state === 'both_mapped') {
          alreadyMapped.oddsApiEventId = oddsGame.id
          CHANGED_MAPPING_GAME_IDS.add(alreadyMapped.id)
        }
        if (plan.action === 'skip_doubleheader') {
          console.warn(`    ⚠️  ${alreadyMapped.id} start differs from event ${oddsGame.id.substring(0, 8)}... by ${driftH}h; doubleheader — re-map skipped`)
        } else if (plan.action === 'keep') {
          console.warn(`    ⚠️  ${alreadyMapped.id} start differs from event ${oddsGame.id.substring(0, 8)}... by ${driftH}h; no better row — kept`)
        }
      }
      alreadyMappedCount++
      continue
    }
    
    // Debug specific game
    if (oddsGame.away_team.includes('Utah') && oddsGame.home_team.includes('Toronto')) {
      console.log(`  🔍 Debugging UTA @ TOR mapping:`)
      console.log(`     Odds API: ${oddsGame.away_team} @ ${oddsGame.home_team}`)
      console.log(`     Checking ${dbGames.length} database games...`)
      const utaGames = dbGames.filter(g => 
        (g.away?.abbr === 'UTA' || g.away?.name?.includes('Utah')) &&
        (g.home?.abbr === 'TOR' || g.home?.name?.includes('Toronto'))
      )
      console.log(`     Found ${utaGames.length} UTA @ TOR games in database`)
      utaGames.forEach(g => {
        console.log(`       - ${g.id} (${new Date(g.date).toISOString().split('T')[0]}) - Mapped: ${g.oddsApiEventId ? 'Yes' : 'No'}`)
      })
    }
    
    // Match by team names, then pick the DB game closest to the EVENT's commence_time
    const { game: dbGame, reason: missReason } = matchOddsApiEventToGame({
      event: oddsGame,
      sport,
      date,
      dbGames,
      isReclaimable,
    })
    
    if (dbGame) {
      const claimed = await claimExclusiveOddsEventId(supabase, { gameId: dbGame.id, eventId: oddsGame.id })
      if (claimed.state === 'unchanged') {
        console.error(`    ❌ Mapping error for ${dbGame.id}: ${claimed.error?.message || claimed.state}`)
      } else {
        console.log(`    ✅ Mapped: ${dbGame.away.abbr} @ ${dbGame.home.abbr} → ${oddsGame.id.substring(0, 8)}...`)
        if (dbGame.oddsApiEventId && dbGame.oddsApiEventId !== oddsGame.id) {
          console.log(`       (reclaimed from stale event ${String(dbGame.oddsApiEventId).substring(0, 8)}... no longer in feed)`)
        }
        CHANGED_MAPPING_GAME_IDS.add(dbGame.id)
        if (claimed.ok) {
          const extras = (claimed.cleared || []).filter((row) => row?.id && row.id !== dbGame.id)
          syncExclusiveEventMapping(dbGames, { keepId: dbGame.id, eventId: oddsGame.id })
          if (extras.length > 0) {
            console.log(`       (cleared the same event from ${extras.length} other Game row(s))`)
            for (const row of extras) CHANGED_MAPPING_GAME_IDS.add(row.id)
          }
        } else {
          dbGame.oddsApiEventId = oddsGame.id
        }
        mapped++
      }
    } else {
      const reason = missReason || 'not_in_slate'
      unmappedReasons.push(reason)
      unmapped.push(formatUnmappedOddsEventLine(oddsGame, reason))
    }
  }
  
  console.log(`  ✅ Mapped ${mapped} new games${remapped ? `, re-mapped ${remapped}` : ''}`)
  if (alreadyMappedCount > 0) {
    console.log(`  ℹ️  ${alreadyMappedCount} games already correctly mapped`)
  }
  if (unmapped.length > 0) {
    console.log(`  ⚠️  Unmapped Odds API events:`)
    unmapped.forEach(game => console.log(`     - ${game}`))
    console.log(`  📊 ${summarizeUnmappedOddsReasons(unmappedReasons).summary}`)
  }
  
  return mapped + alreadyMappedCount  // Return total count of mapped games (new + existing)
}

async function saveGameOdds(games, sport, date) {
  if (games.length === 0) return
  
  const dateStr = date || new Date().toISOString().split('T')[0]
  
  // First, map event IDs (pass date for filtering)
  const mappedCount = await mapAndSaveEventIds(games, sport, dateStr)
  
  // Wait a moment for database updates to propagate
  await new Promise(resolve => setTimeout(resolve, 500))
  
  // Get mapping of Odds API event ID → our database game ID (filter by date)
  // Query ALL games with oddsApiEventId (including just mapped ones)
  const dateStart = new Date(dateStr)
  dateStart.setHours(0, 0, 0, 0)
  const dateEnd = new Date(dateStr)
  dateEnd.setHours(23, 59, 59, 999)
  
  // Also build a lookup from the odds games we just mapped
  const justMappedEventIds = new Set()
  if (mappedCount > 0) {
    // Get the games we just mapped by querying with the odds API event IDs
    const oddsEventIds = games.map(g => g.id)
    const { data: justMappedGames } = await supabase
      .from('Game')
      .select('id, oddsApiEventId, date, status')
      .eq('sport', sport)
      .in('oddsApiEventId', oddsEventIds)
    
    if (justMappedGames) {
      justMappedGames.forEach(g => {
        if (g.oddsApiEventId) {
          justMappedEventIds.add(g.oddsApiEventId)
        }
      })
      console.log(`  📋 Found ${justMappedGames.length} newly mapped games in database`)
    }
  }
  
  // PRIORITY 1: Direct lookup by event IDs from odds API (most reliable)
  // This works regardless of date - if a game is mapped, we can find it
  const allEventIds = games.map(g => g.id)
  let { data: dbGames, error: queryError } = await supabase
    .from('Game')
    .select('id, oddsApiEventId, date, status')
    .eq('sport', sport)
    .in('oddsApiEventId', allEventIds)
  
  if (queryError) {
    console.warn(`  ⚠️  Error querying games by event IDs: ${queryError.message}`)
    dbGames = []
  }
  
  console.log(`  📋 Direct lookup by event IDs: Found ${dbGames?.length || 0} mapped games`)
  
  // PRIORITY 2: If direct lookup didn't find all games, try date-based lookup
  if ((!dbGames || dbGames.length < games.length) && games.length > 0) {
    console.log(`  🔍 Direct lookup incomplete, trying date-based lookup...`)
    const dateStart = new Date(dateStr)
    dateStart.setHours(0, 0, 0, 0)
    const dateEnd = new Date(dateStr)
    dateEnd.setHours(23, 59, 59, 999)
    
    const { data: dateGames, error: dateError } = await supabase
      .from('Game')
      .select('id, oddsApiEventId, date, status')
      .eq('sport', sport)
      .gte('date', dateStart.toISOString())
      .lte('date', dateEnd.toISOString())
      .not('oddsApiEventId', 'is', null)
    
    if (dateError) {
      console.warn(`  ⚠️  Error querying games by date: ${dateError.message}`)
    } else if (dateGames) {
      // Merge with existing results, avoiding duplicates
      const existingIds = new Set((dbGames || []).map(g => g.id))
      const newGames = dateGames.filter(g => !existingIds.has(g.id))
      if (newGames.length > 0) {
        dbGames = [...(dbGames || []), ...newGames]
        console.log(`  📅 Date lookup found ${newGames.length} additional games`)
      }
    }
    
    // If still not enough, try ±1 day range
    if ((!dbGames || dbGames.length < games.length) && games.length > 0) {
      console.log(`  🔍 Trying ±1 day range...`)
      const expandedStart = new Date(dateStart)
      expandedStart.setDate(expandedStart.getDate() - 1)
      const expandedEnd = new Date(dateEnd)
      expandedEnd.setDate(expandedEnd.getDate() + 1)
      
      const { data: expandedGames, error: expandedError } = await supabase
        .from('Game')
        .select('id, oddsApiEventId, date, status')
        .eq('sport', sport)
        .gte('date', expandedStart.toISOString())
        .lte('date', expandedEnd.toISOString())
        .not('oddsApiEventId', 'is', null)
      
      if (expandedError) {
        console.warn(`  ⚠️  Error querying expanded range: ${expandedError.message}`)
      } else if (expandedGames) {
        const existingIds = new Set((dbGames || []).map(g => g.id))
        const newGames = expandedGames.filter(g => !existingIds.has(g.id))
        if (newGames.length > 0) {
          dbGames = [...(dbGames || []), ...newGames]
          console.log(`  📅 ±1 day range found ${newGames.length} additional games`)
        }
      }
    }
  }
  
  // Create lookup map from all found games. Shared event IDs pick the
  // row closest to the Odds API commence_time, preferring a non-final.
  const eventTimeByEventId = {}
  for (const game of games) {
    if (game?.id) eventTimeByEventId[game.id] = eventCommenceMs(game.commence_time, dateStr)
  }
  const eventIdToGameId = {}
  const pickedByEvent = buildEventIdToGameMap(dbGames, eventTimeByEventId)
  for (const [eventId, picked] of Object.entries(pickedByEvent)) {
    eventIdToGameId[eventId] = picked.id
  }
  
  console.log(`  ✅ Total mapped games for lookup: ${Object.keys(eventIdToGameId).length} out of ${games.length} odds games`)
  
  // Debug: Show which games we found vs which we're looking for
  if (Object.keys(eventIdToGameId).length < games.length) {
    const foundIds = Object.keys(eventIdToGameId)
    const missingIds = games.filter(g => !foundIds.includes(g.id)).map(g => g.id.substring(0, 16) + '...')
    console.log(`  ⚠️  Missing ${games.length - foundIds.length} game mappings`)
    if (missingIds.length <= 5) {
      console.log(`     Missing event IDs: ${missingIds.join(', ')}`)
    }
  }
  
  console.log(`  💾 Saving odds to database (${Object.keys(eventIdToGameId).length} games mapped, ${mappedCount} just mapped)...`)
  
  let saved = 0
  for (const game of games) {
    // Look up our database game ID
    let ourGameId = eventIdToGameId[game.id]
    
    if (!ourGameId) {
      // Try to find by team names as a last resort
      console.log(`    🔍 Attempting team name match for ${game.away_team} @ ${game.home_team}...`)
      const teamMatch = await findGameByTeamNames(game.home_team, game.away_team, sport, dateStr, game.id)
      if (teamMatch) {
        console.log(`    ✅ Found game by team match: ${teamMatch.id}`)
        // Update the mapping
        const claimed = await claimExclusiveOddsEventId(supabase, { gameId: teamMatch.id, eventId: game.id })
        if (claimed.state === 'unchanged') {
          console.warn(`    ⚠️  Failed to update mapping: ${claimed.error?.message || claimed.state}`)
        } else {
          eventIdToGameId[game.id] = teamMatch.id
          ourGameId = teamMatch.id
          CHANGED_MAPPING_GAME_IDS.add(teamMatch.id)
          if (claimed.ok) {
            syncExclusiveEventMapping(dbGames, { keepId: teamMatch.id, eventId: game.id })
            for (const row of claimed.cleared || []) {
              if (row?.id) CHANGED_MAPPING_GAME_IDS.add(row.id)
            }
          }
        }
      } else {
        console.warn(`    ⚠️  No database game found for Odds API event ${game.id.substring(0, 16)}... (${game.away_team} @ ${game.home_team})`)
        continue
      }
    }
    
    try {
      for (const bookmaker of game.bookmakers || []) {
        for (const market of bookmaker.markets || []) {
          const outcomes = market.outcomes || []
          
          // Determine away and home prices
          let priceAway = null, priceHome = null, spread = null, total = null
          
          if (market.key === 'h2h' && outcomes.length >= 2) {
            const homeOutcome = outcomes.find(o => o.name === game.home_team)
            const awayOutcome = outcomes.find(o => o.name === game.away_team)
            if (homeOutcome && awayOutcome) {
              priceHome = homeOutcome.price
              priceAway = awayOutcome.price
            } else {
              // Can't determine home/away — skip rather than guess
              continue
            }
          } else if (market.key === 'spreads' && outcomes.length >= 2) {
            const home = outcomes.find(o => o.name === game.home_team) || outcomes.find(o => o.name === 'Home' || o.name?.includes('Home'))
            const away = outcomes.find(o => o.name === game.away_team) || outcomes.find(o => o.name === 'Away' || o.name?.includes('Away'))
            spread = spreadPointFromOddsApiOutcomes(outcomes, game.home_team, game.away_team)
            priceAway = away?.price
            priceHome = home?.price
          } else if (market.key === 'totals' && outcomes.length >= 2) {
            // Try multiple fields for total value
            total = market.description ? parseFloat(market.description) : null
            if (!total && outcomes[0]?.point != null) {
              total = parseFloat(outcomes[0].point)
            }
            if (!total && outcomes[0]?.description) {
              total = parseFloat(outcomes[0].description)
            }
            if (!total && outcomes[1]?.point != null) {
              total = parseFloat(outcomes[1].point)
            }
            if (!total && outcomes[1]?.description) {
              total = parseFloat(outcomes[1].description)
            }
            // For totals, first outcome is typically "Over", second is "Under"
            // But we need to check which is which
            const overOutcome = outcomes.find(o => o.name === 'Over' || o.name?.toLowerCase().includes('over'))
            const underOutcome = outcomes.find(o => o.name === 'Under' || o.name?.toLowerCase().includes('under'))
            if (!overOutcome || !underOutcome) continue
            priceAway = overOutcome.price
            priceHome = underOutcome.price
          }
          
          if (!priceAway || !priceHome) continue
          
          const includeCommenceTime = await oddsTableHasCommenceTime()
          const includeQuotedAt = await oddsTableHasQuotedAt(supabase)
          let oddsRow = oddsInsertPayload({
            id: generateId(),
            gameId: ourGameId,
            book: bookmaker.title,
            market: market.key,
            priceAway,
            priceHome,
            spread,
            total,
            ts: new Date().toISOString(),
            commenceTime: game.commence_time,
            includeCommenceTime,
            quoteTime: bookmakerQuoteTimeIso(bookmaker, market),
            includeQuotedAt,
          })
          const inserted = await insertOddsRowResolvingSchema(supabase, oddsRow)
          const error = inserted?.error
          if (
            Object.prototype.hasOwnProperty.call(oddsRow, 'commence_time')
            && inserted?.payload
            && !Object.prototype.hasOwnProperty.call(inserted.payload, 'commence_time')
          ) {
            oddsHasCommenceTime = false
          }
          
          // Ignore duplicate key errors (code 23505)
          if (error) {
            if (!error.code?.includes('23505')) {
              console.error(`    ❌ Save error: ${error.message} (code: ${error.code})`)
            }
          } else {
            saved++
          }
        }
      }
    } catch (error) {
      console.error(`    ❌ Processing error: ${error.message}`)
    }
  }
  
  console.log(`  ✅ Saved ${saved} odds records`)
}

// ============================================================================
// PLAYER PROPS FETCHING
// ============================================================================

async function fetchPlayerProps(sport, date, oddsGames, ignoreCache = false) {
  const sportConfig = SPORTS[sport]
  if (!sportConfig) return []
  
  console.log(`\n👤 Fetching ${sport.toUpperCase()} player props for ${date}...`)
  
  try {
    // Use event IDs from the odds API response (not our database IDs)
    if (!oddsGames || oddsGames.length === 0) {
      console.log(`  ℹ️  No games available for props`)
      return []
    }
    
    console.log(`  📅 Found ${oddsGames.length} games from Odds API`)

    // Only fetch props for Odds API events already mapped to a Game (oddsApiEventId).
    // Same slate window as mapAndSaveEventIds (NFL week / ET ±3+4).
    const bounds = oddsEventSlateBounds({ sport, date })

    const { data: mappedRows, error: mappedError } = await supabase
      .from('Game')
      .select('id, oddsApiEventId, date, status')
      .eq('sport', sport)
      .not('oddsApiEventId', 'is', null)
      .gte('date', bounds.startIso)
      .lte('date', bounds.endIso)

    if (mappedError) {
      console.log(`  ⚠️  Error loading mapped ESPN games for ${sport.toUpperCase()} props: ${mappedError.message}`)
      console.log(`  ⚠️  No mapped ESPN games for ${sport.toUpperCase()} props — skipping ${oddsGames.length} Odds API events`)
      return []
    }

    const eventTimeByEventId = {}
    for (const game of oddsGames || []) {
      if (game?.id) eventTimeByEventId[game.id] = eventCommenceMs(game.commence_time, date)
    }
    const pickedByEvent = buildEventIdToGameMap(mappedRows, eventTimeByEventId)
    const mappedEventIds = new Set(Object.keys(pickedByEvent))
    // PlayerPropCache.gameId stores OUR Game.id, not the Odds API event id.
    const eventIdToOurGameId = new Map(
      Object.entries(pickedByEvent).map(([eventId, row]) => [eventId, row.id])
    )
    const eventIdToGameDate = new Map(
      Object.entries(pickedByEvent).map(([eventId, row]) => [eventId, row.date])
    )
    const totalOddsEvents = oddsGames.length
    const mappedOddsGames = oddsGames.filter(game => mappedEventIds.has(game.id))
    const skippedUnmapped = totalOddsEvents - mappedOddsGames.length

    if (mappedOddsGames.length === 0) {
      console.log(`  ⚠️  No mapped ESPN games for ${sport.toUpperCase()} props — skipping ${totalOddsEvents} Odds API events`)
      return []
    }

    console.log(`  🔗 Fetching props for ${mappedOddsGames.length} mapped events (skipped ${skippedUnmapped} unmapped Odds API events)`)
    
    let allProps = []
    
    for (const game of mappedOddsGames) {
      // Use The Odds API's event ID (hash format)
      const eventId = game.id
      const gameDisplayName = game.home_team && game.away_team 
        ? `${game.away_team} vs ${game.home_team}` 
        : `Game ${eventId.slice(0, 8)}...`
      
      // Cache is keyed by our Game.id (PlayerPropCache.gameId) and fetchedAt,
      // and only counts props fetched since midnight ET today so yesterday's
      // morning pull never suppresses today's.
      const ourGameId = eventIdToOurGameId.get(eventId)
      const propsTtl = propsCacheMaxAgeMs({
        sport,
        gameInstant: eventIdToGameDate.get(eventId) || game.commence_time,
        now: new Date(),
        todayMaxAgeMs: Math.min(CACHE_DURATION.PROPS, msSinceEtMidnight()),
        adjacentMaxAgeMs: nflAdjacentPropsTtlMs(),
      })
      const isCached = shouldCheckPropsCache({ ignoreCache, ourGameId, changedGameIds: CHANGED_MAPPING_GAME_IDS })
        ? await checkCache('PlayerPropCache',
          { gameId: ourGameId },
          propsTtl,
          false,  // ignoreCache already handled by shouldCheckPropsCache
          'fetchedAt'
        )
        : false
      
      if (isCached) {
        console.log(`    ✅ Cache hit for ${gameDisplayName}`)
        continue
      }
      
      try {
        // Select correct markets for sport
        let markets
        if (sport === 'nfl') markets = NFL_PROP_MARKETS
        else if (sport === 'mlb') markets = MLB_PROP_MARKETS
        else if (sport === 'nhl') markets = NHL_PROP_MARKETS
        else markets = []
        
        const marketsParam = markets.join(',')
        
        // Use The Odds API event ID in the endpoint
        const endpoint = `/v4/sports/${sportConfig.id}/events/${eventId}/odds`
        const params = `?regions=us&markets=${marketsParam}&dateFormat=iso`
        
        const propsData = await callOddsAPI(endpoint + params)
        if (!propsData) {
          console.log(`  ⏸️  Remaining prop fetches skipped (${formatOddsBudgetStatus(getOddsBudget().status())})`)
          break
        }

        allProps.push({ 
          gameId: eventId, 
          homeTeam: game.home_team || '',
          awayTeam: game.away_team || '',
          commenceTime: game.commence_time || null,
          props: propsData
        })
        console.log(`    ✅ Fetched props for ${gameDisplayName}`)
        
      } catch (error) {
        console.error(`    ⚠️  Error fetching props for ${gameDisplayName}: ${sanitizedErrorMessage(error, ODDS_API_KEY)}`)
      }
    }
    
    return allProps
    
  } catch (error) {
    console.error(`  ❌ Error fetching player props: ${sanitizedErrorMessage(error, ODDS_API_KEY)}`)
    return []
  }
}

// ============================================================================
// EDGE CALCULATION HELPERS
// ============================================================================

/**
 * Convert decimal odds to implied probability
 * The Odds API returns DECIMAL odds (1.95, 2.10, etc), not American odds
 */
function oddsToImpliedProbability(decimalOdds) {
  // Decimal odds formula: probability = 1 / decimal_odds
  return 1 / decimalOdds
}

/**
 * Calculate our probability estimate
 * 
 * TEMPORARY: Until we build a real model based on historical data,
 * we use the bookmaker's implied probability directly.
 * 
 * TODO: Replace with real model using:
 * - Player season stats (goals/assists per game)
 * - Historical PropValidation data (our tracked results)
 * - Opponent defensive stats
 * - Home/away splits
 * - Recent form (last 5-10 games)
 */
function calculateOurProbability(pick, threshold, impliedProb) {
  return impliedProb
}

/**
 * Get confidence level based on probability (how likely to hit)
 * NOT based on edge - edge is about value, confidence is about likelihood
 * 
 * High confidence = High probability of hitting
 * Medium confidence = Moderate probability
 * Low confidence = Lower probability (but still might have value!)
 */
function getConfidence(probability) {
  if (probability >= 0.65) return 'high'
  if (probability >= 0.50) return 'medium'
  if (probability >= 0.35) return 'low'
  return 'very_low'
}

function upgradeConfidence(current) {
  const levels = ['very_low', 'low', 'medium', 'high', 'very_high']
  const idx = levels.indexOf(current)
  return idx < levels.length - 1 ? levels[idx + 1] : current
}

// ============================================================================
// PLAYER PROPS FETCHING AND SAVING
// ============================================================================

async function savePlayerProps(gameProps, sport) {
  if (gameProps.length === 0) return
  
  // Get mapping of Odds API event ID → our database game ID
  // Include status so we can redirect props away from final games
  const eventIds = gameProps.map(gp => gp.gameId)
  const { data: dbGames, error } = await supabase
    .from('Game')
    .select('id, oddsApiEventId, date, status, homeId, awayId')
    .eq('sport', sport)
    .in('oddsApiEventId', eventIds)
  
  if (error) {
    console.warn(`  ⚠️  Error querying games for props: ${error.message}`)
  }
  
  // Final games may redirect props to the next scheduled sibling,
  // including rematches with home and away reversed.
  // not_needed / cancelled must not move props onto another game.
  const skippedGames = (dbGames || []).filter((g) => propSaveDecision(g) === 'skip')
  for (const skipped of skippedGames) {
    console.log(`  ⏭️  Skipping props for ${skipped.id} (status=${skipped.status}; not moving onto another game)`)
  }
  const skippedGameIds = new Set(skippedGames.map((g) => g.id))
  const eventTimeByEventId = Object.fromEntries(
    gameProps.map((gp) => [gp.gameId, eventCommenceMs(gp.commenceTime)])
  )

  function landingRowsFrom(rows) {
    return gamesEligibleForPropSave(rows).filter((g) => !skippedGameIds.has(g.id))
  }

  let landingRows = landingRowsFrom(dbGames)
  let pickedByEvent = buildEventIdToGameMap(landingRows, eventTimeByEventId)

  // If direct lookup didn't find all, try broader query then re-pick.
  if (Object.keys(pickedByEvent).length < eventIds.length) {
    console.log(`  🔍 Direct lookup incomplete, trying broader query...`)
    const { data: allMappedGames } = await supabase
      .from('Game')
      .select('id, oddsApiEventId, date, status, homeId, awayId')
      .eq('sport', sport)
      .not('oddsApiEventId', 'is', null)
      .in('oddsApiEventId', eventIds)

    if (allMappedGames) {
      const extraSkipped = allMappedGames.filter((g) => propSaveDecision(g) === 'skip')
      for (const skipped of extraSkipped) skippedGameIds.add(skipped.id)
      const byId = new Map(landingRows.map((g) => [g.id, g]))
      for (const row of landingRowsFrom(allMappedGames)) {
        if (!byId.has(row.id)) {
          landingRows.push(row)
          byId.set(row.id, row)
        }
      }
      pickedByEvent = buildEventIdToGameMap(landingRows, eventTimeByEventId)
    }
  }

  const finalGames = Object.values(pickedByEvent).filter((g) => propSaveDecision(g) === 'redirect')
  const siblingLookup = {}
  if (finalGames.length > 0) {
    console.log(`  ⚠️  ${finalGames.length} mapped games are final — looking for next scheduled sibling...`)
    for (const fg of finalGames) {
      const candidates = []
      for (const pair of finishedGameRedirectTeamPairs(fg)) {
        const { data: nextGames } = await supabase
          .from('Game')
          .select('id, date, status, homeId, awayId')
          .eq('sport', sport)
          .eq('homeId', pair.homeId)
          .eq('awayId', pair.awayId)
          .in('status', FINISHED_GAME_REDIRECT_STATUSES)
          .gt('date', fg.date)
          .order('date', { ascending: true })
        candidates.push(...(nextGames || []))
      }
      const nextGame = pickFinishedGameRedirect(fg, candidates)
      if (nextGame) {
        siblingLookup[fg.id] = nextGame
        console.log(`    🔄 Redirecting ${fg.id} → ${nextGame.id}`)
      }
    }
  }

  const eventIdToGameData = {}
  for (const [eventId, mappedGame] of Object.entries(pickedByEvent)) {
    eventIdToGameData[eventId] = {
      mappedGame,
      redirectGame: siblingLookup[mappedGame.id] || null,
    }
  }
  
  console.log(`  💾 Saving player props to database (${Object.keys(eventIdToGameData).length} games mapped out of ${eventIds.length} props)...`)
  
  let saved = 0
  let skipped = 0
  let errors = 0
  
  // Build cross-bookmaker edge data BEFORE iterating
  const edgeMap = buildLineShoppingEdges(gameProps)
  const edgesWithValue = [...edgeMap.entries()].filter(([, e]) => e.edge > 0.01)
  console.log(`    📈 Line shopping: ${edgeMap.size} props analyzed, ${edgesWithValue.length} with edge > 1%`)
  if (edgesWithValue.length > 0) {
    console.log(`    🔍 Top edges found:`)
    edgesWithValue.sort((a, b) => b[1].edge - a[1].edge).slice(0, 10).forEach(([key, e]) => {
      const parts = key.split('|')
      const player = parts[1], mkt = parts[2], line = parts[3], pick = parts[4]
      console.log(`      ${player.padEnd(22)} ${mkt.padEnd(20)} ${pick} ${line} → edge: ${(e.edge*100).toFixed(2)}% (${e.numBooks} books, best@${e.bestBook} at ${e.bestPrice})`)
    })
  }
  
  // BATCH INSERT: Collect best-odds version of each prop (deduplicated)
  const allPropsToInsert = []
  const seenProps = new Set()
  
  for (const { gameId, props, commenceTime } of gameProps) {
    const landingSource = eventIdToGameData[gameId]
    const landing = resolvePropLanding({
      mappedGame: landingSource?.mappedGame || landingSource || null,
      redirectGame: landingSource?.redirectGame || null,
      commenceTime,
    })
    const ourGameId = landing.gameId
    
    if (!ourGameId) {
      console.warn(`    ⚠️  No database game found for Odds API event ${gameId}`)
      continue
    }
    
    try {
      for (const bookmaker of props.bookmakers || []) {
        for (const market of bookmaker.markets || []) {
          for (const outcome of market.outcomes || []) {
            const playerName = outcome.description || outcome.name
            const line = outcome.point ?? (market.description ? parseFloat(market.description) : null)
            const price = outcome.price
            const pick = (outcome.name || '').toLowerCase()
            
            if (!playerName || line === null || line === undefined || !price) {
              skipped++
              continue
            }
            if (!['over', 'under'].includes(pick)) {
              skipped++
              continue
            }
            
            // Legacy cache id keeps market.key, including *_alternate.
            const propId = canonicalPlayerPropCacheId({
              gameId: ourGameId,
              playerName,
              type: market.key,
              threshold: line,
              pick,
            })
            if (!propId) {
              skipped++
              continue
            }
            
            // Only store the best-odds version of each prop (skip if already seen)
            const edgeLookup = `${gameId}|${playerName}|${market.key}|${line}|${pick}`
            const lineShop = edgeMap.get(edgeLookup)
            
            if (seenProps.has(propId)) {
              skipped++
              continue
            }
            
            const bestPrice = lineShop?.bestPrice || price
            const bestBook = lineShop?.bestBook || bookmaker.title
            const vigFreeProb = lineShop?.vigFreeProb || (1 / bestPrice) * 0.955
            const edge = lineShop?.edge || 0
            const numBooks = lineShop?.numBooks || 1
            
            if (edge > 0.50) {
              skipped++
              continue
            }
            
            let confidence = getConfidence(vigFreeProb)
            if (numBooks >= 5) confidence = 'high'
            else if (numBooks >= 4 && edge > 0.01) confidence = 'high'
            else if (numBooks >= 3) confidence = upgradeConfidence(confidence)
            
            let qualityScore = calculateQualityScore({
              probability: vigFreeProb,
              edge: edge,
              confidence: confidence
            })
            
            // "Under 0.5" on binary stats is trivially high probability with
            // terrible juice (-250 to -900). No bettor takes these — heavily penalize.
            if (pick === 'under' && line <= 0.5) {
              qualityScore = qualityScore * 0.25
            }
            
            // Boost commonly-bet, actionable prop types
            if (market.key === 'player_goals' || market.key === 'player_goal_scorer_anytime') {
              qualityScore = qualityScore * 1.15
            }
            // SOG at 2.5+ and points/assists over are the bread-and-butter NHL props
            if (market.key === 'player_shots_on_goal' && line >= 2.5) {
              qualityScore = qualityScore * 1.1
            }
            
            seenProps.add(propId)
            const gameTime = landing.gameTime

            let category = null
            if (sport === 'mlb') {
              category = market.key.startsWith('pitcher_') ? 'pitching' : 'batting'
            }

            allPropsToInsert.push(withLineShopQuoteFields({
              id: generateId(),
              propId,
              gameId: ourGameId,
              playerName,
              type: market.key,
              pick,
              threshold: line,
              odds: bestPrice,
              probability: vigFreeProb,
              edge: edge,
              confidence: confidence,
              qualityScore: qualityScore,
              numBooks,
              sport,
              category,
              bookmaker: bestBook,
              gameTime,
              fetchedAt: new Date().toISOString(),
              expiresAt: propCacheExpiresAt({ now: new Date(), gameTime, sport }),
              isStale: false
            }, lineShop))
          }
        }
      }
    } catch (error) {
      console.error(`    ❌ Processing error: ${error.message}`)
      errors++
    }
  }
  
  const injurySnapshot = await loadInjurySnapshot({ supabase, log: console })
  const availability = applyInjuryAvailability(
    allPropsToInsert.map((prop) => ({ ...prop, sport })),
    injurySnapshot,
    { log: console },
  )
  if (availability.skipped.length) {
    console.log(`    📌 Injury/starter: skipped ${availability.skipped.length} cached prop(s)`)
    skipped += availability.skipped.length
  }
  const propsToInsert = availability.kept.map(({ availabilityFlags, ...row }) => row)

  console.log(`    📊 Prepared ${propsToInsert.length} props for insertion (${skipped} skipped)`)
  
  // BATCH INSERT in chunks of 500 (Supabase limit)
  const BATCH_SIZE = 500
  for (let i = 0; i < propsToInsert.length; i += BATCH_SIZE) {
    const batch = propsToInsert.slice(i, i + BATCH_SIZE)
    
    try {
      const { error } = await writePlayerPropCacheRows(supabase, batch, 'upsert')
      
      if (error) {
        // Try individual inserts for this batch if upsert fails
        console.log(`    ⚠️  Batch upsert failed, trying individual inserts...`)
        for (const prop of batch) {
          const { error: insertError } = await writePlayerPropCacheRows(supabase, [prop], 'insert')
          
          if (insertError) {
            if (!insertError.code?.includes('23505')) {
              errors++
            }
          } else {
            saved++
          }
        }
      } else {
        saved += batch.length
      }
      
      // Progress indicator
      const progress = Math.min(i + BATCH_SIZE, propsToInsert.length)
      console.log(`    💾 Saved ${progress}/${propsToInsert.length} props...`)
      
    } catch (batchError) {
      console.error(`    ❌ Batch error: ${batchError.message}`)
      errors++
    }
  }
  
  console.log(`  ✅ Saved ${saved} prop records (${errors} errors)`)
}

// ============================================================================
// AUTO-SAVE TOP PROPS FOR VALIDATION
// ============================================================================

async function autoSaveTopPropsForValidation(sport) {
  console.log(`\n📊 Auto-saving top ${sport.toUpperCase()} props for validation...`)
  
  const now = new Date().toISOString()
  
  // Fetch top quality props from cache
  // Oversample so the juice-trap filter still leaves up to 50 real plays
  const { data: candidates, error } = await supabase
    .from('PlayerPropCache')
    .select('*')
    .eq('sport', sport)
    .eq('isStale', false)
    .gte('expiresAt', now)
    .gte('qualityScore', 35)  // Only high quality
    .gte('probability', 0.55) // Only 55%+ probability
    .order('qualityScore', { ascending: false })
    .limit(250)
  
  if (error) {
    console.log(`  ⚠️ Error fetching top props: ${error.message}`)
    return
  }
  
  const { rows: publishedUpcoming, error: publishedError } = await loadPublishedEligibleForAutoSave(supabase, {
    sport,
    now,
    paginate: paginateSupabaseSelect,
  })
  if (skipAutoSaveAfterPublishedPrefetchError(publishedError, sport)) return
  const selected = selectAutoSaveValidationProps(candidates, publishedUpcoming)
  const injurySnapshot = await loadInjurySnapshot({ supabase, log: console })
  const topProps = applyInjuryAvailability(selected, injurySnapshot, { log: console }).kept

  if (!topProps || topProps.length === 0) {
    console.log(`  ℹ️ No high-quality props found to save for validation`)
    return
  }
  
  console.log(`  🎯 Found ${topProps.length} top props to save for validation`)
  
  let saved = 0
  let skipped = 0
  
  for (const prop of topProps) {
    try {
      // Check if already saved
      const { data: existing } = await supabase
        .from('PropValidation')
        .select('id')
        .eq('propId', prop.propId)
        .maybeSingle()
      
      if (existing) {
        skipped++
        continue
      }
      
      // Verify game exists
      const { data: game } = await supabase
        .from('Game')
        .select('id, sport')
        .eq('id', prop.gameId)
        .maybeSingle()
      
      if (!game) {
        continue
      }
      
      // Determine tier based on quality score
      const tier = prop.qualityScore >= 40 ? 'elite' : 
                   prop.qualityScore >= 35 ? 'high' : 'good'
      
      // Save to validation
      const validationData = attachNumBooks({
        id: generateId(),
        propId: prop.propId,
        gameIdRef: prop.gameId,
        playerName: prop.playerName,
        propType: prop.type,
        threshold: prop.threshold,
        prediction: prop.pick,
        projectedValue: prop.projection || 0,
        confidence: prop.confidence || 'medium',
        edge: prop.edge || 0,
        odds: prop.odds || null,
        probability: prop.probability || null,
        qualityScore: prop.qualityScore,
        source: 'system_generated',
        parlayId: null,
        status: 'pending',
        sport: prop.sport,
        timestamp: new Date().toISOString(),
        notes: [ `tier:${tier},auto-saved`, ...(prop.availabilityFlags || []) ].join(',')
      }, prop)
      
      const { error: saveError } = await supabase
        .from('PropValidation')
        .insert(validationData)
      
      if (!saveError) {
        saved++
      }
      
    } catch (err) {
      // Skip on error
    }
  }
  
  console.log(`  ✅ Saved ${saved} props for validation (${skipped} already tracked)`)
}

async function autoSavePublishedPropsForValidation(sport) {
  if (!isPublicPropSport(sport)) return

  console.log(`\n📌 Recording Published-eligible ${sport.toUpperCase()} props for tomorrow's grades...`)

  try {
    const { persistPublishedEligibleProps } = await import('../lib/validation.js')
    // Sport-scoped cache read so we do not double-scan other oceans.
    const now = new Date().toISOString()
    const { data, error } = await supabase
      .from('PlayerPropCache')
      .select('*')
      .eq('sport', sport)
      .eq('isStale', false)
      .gte('expiresAt', now)
      .gt('edge', 0)
      .gte('qualityScore', 40)
      .order('edge', { ascending: false })
      .limit(200)

    if (error) {
      console.log(`  ⚠️ Published persist fetch failed: ${error.message}`)
      return
    }

    const eligible = (data || []).filter((prop) => isPublishedEligibleProp(prop))
    const saved = await persistPublishedEligibleProps(eligible)
    console.log(`  ✅ Published track: ${saved.length} recorded (${eligible.length} cleared the bar)`)
    return saved
  } catch (error) {
    console.log(`  ⚠️ Published persist failed: ${error.message}`)
  }
}

// ============================================================================
// SINGLE-GAME FETCH (--game / --event)
// ============================================================================

const SINGLE_GAME_SELECT = `
  id, sport, date, status, oddsApiEventId, homeId, awayId,
  home:Team!Game_homeId_fkey(name, abbr),
  away:Team!Game_awayId_fkey(name, abbr)
`

async function loadSingleGameTarget({ gameId, eventId, sport }) {
  let query = supabase.from('Game').select(SINGLE_GAME_SELECT)
  if (gameId) query = query.eq('id', gameId)
  else query = query.eq('oddsApiEventId', eventId)
  if (sport && sport !== 'all') query = query.eq('sport', sport)

  const { data, error } = await query
  if (error) {
    console.error(`❌ Game lookup failed: ${error.message}`)
    return null
  }
  const rows = Array.isArray(data) ? data : (data ? [data] : [])
  if (gameId) return rows[0] || null
  return pickSharedEventGame(rows) || null
}

async function fetchSingleGameOdds(game, { eventId, cacheFresh } = {}) {
  const sportConfig = SPORTS[game.sport]
  const resolvedEventId = eventId || game.oddsApiEventId
  if (!sportConfig || !resolvedEventId) return []

  const isCached = await checkCache(
    'Odds',
    { gameId: game.id, market: 'h2h' },
    CACHE_DURATION.MONEYLINE,
    cacheFresh,
  )
  if (isCached) {
    console.log(`  ✅ Cache hit for ${game.id} moneyline — skipping sport-wide odds feed`)
    return [{
      id: resolvedEventId,
      gameId: game.id,
      home_team: game.home?.name || '',
      away_team: game.away?.name || '',
      commence_time: game.date,
      bookmakers: [],
    }]
  }

  const endpoint = oddsApiEventOddsEndpoint(sportConfig.id, resolvedEventId)
  const oddsData = await callOddsAPI(endpoint)
  if (!oddsData) {
    console.log(`  ⏸️  Single-game odds skipped (${formatOddsBudgetStatus(getOddsBudget().status())})`)
    return []
  }
  const games = normalizeOddsApiEventPayload(oddsData)
  console.log(`  ✅ Fetched event odds for ${game.id} (${games.length} event${games.length === 1 ? '' : 's'})`)
  return games
}

async function runSingleGameFetch({ sport, date, dryRun, cacheFresh, gameId, eventId }) {
  const game = await loadSingleGameTarget({ gameId, eventId, sport })
  if (!game) {
    console.error(`❌ Game not found${gameId ? `: ${gameId}` : eventId ? ` for event ${eventId}` : ''}`)
    if (gameId && !eventId) {
      console.error('   Usage: node scripts/fetch-live-odds.js --game <gameId>')
    }
    process.exit(1)
  }

  const sportKey = game.sport
  const sportConfig = SPORTS[sportKey]
  if (!sportConfig) {
    console.error(`❌ Unknown sport: ${sportKey}`)
    process.exit(1)
  }

  const resolvedEventId = eventId || game.oddsApiEventId
  if (!resolvedEventId) {
    console.error(`❌ Game is not mapped to Odds API event ID: ${game.id}`)
    console.error(`   Run: node scripts/fetch-live-odds.js ${sportKey} --cache-fresh`)
    process.exit(1)
  }

  const parsedDate = parseStoredGameDate(game.date)
  const gameDate = parsedDate ? formatEtDateKey(parsedDate) : date
  const awayAbbr = game.away?.abbr || game.away?.name || '?'
  const homeAbbr = game.home?.abbr || game.home?.name || '?'

  console.log(`🎯 Single-game: ${awayAbbr} @ ${homeAbbr} (${game.id})`)
  console.log(`   Event: ${resolvedEventId}`)
  console.log(`   Sport: ${sportKey.toUpperCase()}  Date: ${gameDate}`)

  const gameLinesCached = await checkCache(
    'Odds',
    { gameId: game.id, market: 'h2h' },
    CACHE_DURATION.MONEYLINE,
    cacheFresh,
  )
  const propsTtl = propsCacheMaxAgeMs({
    sport: sportKey,
    gameInstant: game.date,
    now: new Date(),
    todayMaxAgeMs: Math.min(CACHE_DURATION.PROPS, msSinceEtMidnight()),
    adjacentMaxAgeMs: nflAdjacentPropsTtlMs(),
  })
  const propsCached = await checkCache(
    'PlayerPropCache',
    { gameId: game.id },
    propsTtl,
    cacheFresh,
    'fetchedAt',
  )
  const plan = planSingleGameOddsCalls({
    sportId: sportConfig.id,
    eventId: resolvedEventId,
    dryRun,
    cacheFresh,
    gameLinesCached,
    propsCached,
    propMarkets: propMarketsForSport(sportKey),
  })

  if (dryRun) {
    console.log('💡 DRY RUN — no paid Odds API calls (0 credits)')
    console.log(`   Event: ${plan.eventId}`)
    console.log(`   Game lines (${plan.gameLineMarkets}): ${plan.wouldFetchGameLines ? 'WOULD FETCH' : 'would use cache'} (~${plan.gameLineCredits} credits)`)
    const propList = plan.propMarkets.join(',') || '(none)'
    console.log(`   Player props (${propList}): ${plan.wouldFetchProps ? 'WOULD FETCH' : 'would use cache'} (~${plan.propCredits} credits)`)
    console.log(`   Estimated credits if applied: ${plan.totalCreditsIfFetched}`)
    console.log(`   Paid calls this run: ${plan.paidCalls.length} (spendCredits=${plan.spendCredits})`)
    return
  }

  const games = await fetchSingleGameOdds(game, { eventId: resolvedEventId, cacheFresh })
  const fetchedBookmakers = games.some((g) => (g.bookmakers || []).length > 0)
  if (fetchedBookmakers) {
    await saveGameOdds(games, sportKey, gameDate)
  }

  const gameProps = await fetchPlayerProps(sportKey, gameDate, games, cacheFresh)
  if (gameProps.length > 0) {
    await savePlayerProps(gameProps, sportKey)
    await autoSaveTopPropsForValidation(sportKey)
  }
  await autoSavePublishedPropsForValidation(sportKey)
}

// ============================================================================
// MAIN
// ============================================================================

async function main() {
  const { sport, date, dryRun, cacheFresh, gameId, eventId } = cli
  const skipPaidOdds = Boolean(dryRun && (gameId || eventId))
  
  console.log('\n' + '='.repeat(60))
  console.log('⚡ ODDS FETCHER - LOCAL SCRIPT')
  console.log('='.repeat(60))
  console.log(`📅 Date: ${date}`)
  console.log(`🎮 Sport: ${sport}`)
  if (gameId) console.log(`🎯 Game: ${gameId}`)
  if (eventId) console.log(`🎯 Event: ${eventId}`)
  console.log(`🏗️  Mode: ${dryRun ? 'DRY RUN (no paid Odds API, no DB saves)' : 'PRODUCTION'}`)
  console.log(`🔄 Cache: ${cacheFresh ? 'IGNORE (force fresh)' : 'CHECK (use if fresh)'}`)
  console.log('='.repeat(60))
  
  if (!skipPaidOdds && !ODDS_API_KEY) {
    console.error('❌ ODDS_API_KEY not found in .env.local')
    console.error('   Get one at https://the-odds-api.com/clients/dashboard')
    process.exit(1)
  }

  try {
    if (skipPaidOdds) {
      await runSingleGameFetch({ sport, date, dryRun, cacheFresh, gameId, eventId })
      console.log('\n' + '='.repeat(60))
      console.log('✅ Complete! DRY RUN — paid API calls: 0')
      console.log('='.repeat(60))
      return
    }

    const budget = getOddsBudget()
    await runOddsQuotaProbe({
      apiKey: ODDS_API_KEY,
      budget,
      log: console,
    })

    if (gameId || eventId) {
      await runSingleGameFetch({ sport, date, dryRun, cacheFresh, gameId, eventId })
    } else {
      const sports = sport === 'all' ? Object.keys(SPORTS) : [sport]
      
      for (const s of sports) {
        // 1. Fetch and save game odds
        const games = await fetchGameOdds(s, date, cacheFresh)
        if (!dryRun && games.length > 0) {
          await saveGameOdds(games, s, date)
        }
        
        // 2. Fetch and save player props (using The Odds API event IDs from games)
        const gameProps = await fetchPlayerProps(s, date, games, cacheFresh)
        if (!dryRun && gameProps.length > 0) {
          await savePlayerProps(gameProps, s)
          
          // 3. Auto-save top props for validation tracking
          await autoSaveTopPropsForValidation(s)
        }

        // Published track: record bar-clearing MLB/NFL/NHL props even on a
        // cache-hit morning. Reads PlayerPropCache only — no Odds API.
        if (!dryRun) {
          await autoSavePublishedPropsForValidation(s)
        }
      }
    }
    
    console.log('\n' + '='.repeat(60))
    console.log(`✅ Complete! API calls used: ${apiCallsToday}`)
    getOddsBudget().logSummary()
    console.log('='.repeat(60))

    if (!dryRun) {
      await notifyPublicCacheRefresh({
        changed: true,
        reason: 'fetch-live-odds',
      })
    }
    
  } catch (error) {
    console.error('\n❌ Fatal error:', error.message)
    getOddsBudget().logSummary()
    process.exit(1)
  }
}

main()
