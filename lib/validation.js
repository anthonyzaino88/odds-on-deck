// Validation system for tracking projection accuracy over time
// MIGRATED TO SUPABASE - Uses admin client for write operations
import { isSupabaseAdminConfigured, supabaseAdmin as supabase, supabasePublic } from './supabase-admin.js'
import { calculateQualityScore } from './quality-score.js'
import { unitsFromResult, impliedProbabilityFromOdds, detectOddsFormat, toAmericanOdds } from './odds-units.js'
import { getBookCount, attachNumBooks } from './juice-traps.js'
import {
  PUBLISHED_STATS_PREFILTER,
  PUBLISHED_STATS_SELECT,
  PUBLISHED_CLV_SELECT,
  applyPublicArchiveNotesFilter,
  applyShadowPublishedNotesExclusion,
  filterPublicArchiveRows,
  filterOppositePlayerPropSides,
  isOppositePlayerPropSide,
  isPublishedCohort,
  isPublishedEligibleProp,
  isStalePropCacheRow,
  omitStalePropCacheRows,
  isShadowPublishedCohort,
  PUBLISHED_COHORT_TAG,
  publishedPersistNotes,
  publishedValidationUpdateFields,
  publishedValidationWritePlan,
  shouldLockPublishedRecordedPrice,
  SHADOW_PUBLISHED_COHORT_TAG,
  toPublishedValidationFields,
  oppositePlayerPropCacheId,
  summarizePublishedPicks,
  summarizeSidesTotals,
  withAppendedCohortTag,
  withAppendedNoteTokens,
  withPreservedCohortNotes,
  withoutShadowPublished,
} from './published-picks.js'
import { summarizePublicPublishedClv } from './closing-line.js'
import {
  GAME_LINE_SOURCE,
  SIDES_TOTALS_COHORT_TAG,
  gameLineLabel,
  gameLinePropId,
  gameLineValidationWritePlan,
  gradeGameLineFromScores,
  isPublishedGameLineSport,
  isRecordedGameLineSport,
  planGameLineSettlement,
  publicEligibilityAllows,
} from './game-lines.js'
import {
  chooseShadowGameLineSurvivor,
  duplicateShadowGameLineVoidPatch,
  gameLineShadowPersistNotes,
  gameLineShadowPropId,
  isReusableShadowGameLineRow,
} from './game-line-shadow.js'
import {
  voidPropValidationPatch,
} from './game-grade-eligibility.js'
import { isMissingColumnError, propValidationGradeAudit, updateWithOptionalAudit } from './grade-audit.js'
import { attachEntryBook, writeWithOptionalEntryBook } from './line-shopping.js'
import {
  attachEntryLadder,
  oppositePropPick,
  writeWithOptionalEntryLadder,
} from './clv-metrics.js'
import { PUBLIC_VALIDATION_STATUSES } from './api-limits.js'
import { chunkIds, paginateSupabaseSelect, UNPLAYED_PAGE_SIZE } from './unplayed-game-grades.js'
import { isMlbSport, mlbPublishedRecordDecision } from './mlb-recording-window.js'
import { isLegacyNhlModelRecord } from './edge-nfl-nhl.js'
import {
  applyInjuryAvailability,
  loadInjurySnapshot,
} from './injury-availability.js'
import {
  guardPropsByEventRoster,
  formatRosterGuardStatusLine,
  logRosterGuardSummary,
  PUBLISHED_ROSTER_GUARD_SPORTS,
  summarizeRosterGuard,
  withRosterGuardMeta,
  withSharedRosterGuard,
} from './event-roster-eligibility.js'

export const GAME_LINE_PENDING_PAGE_SIZE = UNPLAYED_PAGE_SIZE
export const GAME_LINE_PENDING_ORDER = Object.freeze({ column: 'id', ascending: true })

function writePropValidationExtras(doWrite, payload) {
  return writeWithOptionalEntryBook(
    (body) => writeWithOptionalEntryLadder(doWrite, body),
    payload,
  )
}

/** Homepage/API ISR reads use supabasePublic. /validation and live APIs pass live: true. */
function validationReadClient(options = {}) {
  return options.live ? supabase : supabasePublic
}

export function pendingGameLinesQuery(supabaseClient) {
  return supabaseClient
    .from('PropValidation')
    .select('*')
    .eq('source', GAME_LINE_SOURCE)
    .eq('status', 'pending')
    .in('propType', ['moneyline', 'total'])
    .order(GAME_LINE_PENDING_ORDER.column, { ascending: GAME_LINE_PENDING_ORDER.ascending })
}

export async function fetchPendingGameLines(supabaseClient = supabase) {
  return paginateSupabaseSelect(
    () => pendingGameLinesQuery(supabaseClient),
    { pageSize: GAME_LINE_PENDING_PAGE_SIZE },
  )
}

// Helper to generate unique IDs (Vercel-compatible)
function generateId() {
  // Use crypto.randomUUID() which works in both Node.js and Edge runtime
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 16)
  }
  // Fallback for older environments
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Defense in depth only. No public route reaches recordPropPrediction
 * (Save is localStorage; POST /api/props/save is a 410 no-op).
 * This still refuses a user_saved label and will not overwrite completed
 * or protected system/game-line rows if a caller is reintroduced later.
 */
const PROTECTED_VALIDATION_SOURCES = new Set(['system_generated', 'game_line'])

export function shouldRefusePropPredictionWrite(source, existing) {
  const incoming = String(source || '').toLowerCase().trim()
  if (incoming === 'user_saved') return true
  if (!existing) return false
  const status = String(existing.status || '').toLowerCase().trim()
  if (status === 'completed') return true
  const existingSource = String(existing.source || '').toLowerCase().trim()
  if (PROTECTED_VALIDATION_SOURCES.has(existingSource) && incoming !== existingSource) {
    return true
  }
  return false
}

/**
 * Record a player prop prediction for validation
 * @param {object} prop - The player prop object
 * @param {string} source - Source of the prediction ("user_saved", "parlay_leg", "system_generated")
 * @param {string} parlayId - Optional parlay ID if from a saved parlay
 * @returns {Promise<object>} The created validation record
 */
export async function recordPropPrediction(prop, source = 'system_generated', parlayId = null) {
  try {
    if (shouldRefusePropPredictionWrite(source, null)) {
      console.warn('⚠️ recordPropPrediction refused user_saved write')
      return null
    }
    if (!prop) {
      console.warn('⚠️ No prop provided');
      return null;
    }
    
    if (!prop.playerName) {
      console.warn('⚠️ Missing playerName:', prop);
      return null;
    }
    
    if (!prop.gameId) {
      console.warn('⚠️ Missing gameId:', prop.playerName);
      return null;
    }
    
    // CRITICAL VALIDATION: Verify the game exists and has correct sport
    console.log(`🔍 Validating game ID for ${prop.playerName} (sport: ${prop.sport})...`)
    const { data: game, error: gameError } = await supabase
      .from('Game')
      .select(`
        id, 
        sport, 
        espnGameId,
        home:Team!Game_homeId_fkey(name, abbr),
        away:Team!Game_awayId_fkey(name, abbr)
      `)
      .eq('id', prop.gameId)
      .maybeSingle()
    
    if (gameError) {
      console.error(`❌ Error looking up game ${prop.gameId}:`, gameError)
      return null
    }
    
    if (!game) {
      console.error(`❌ Game ${prop.gameId} not found in database - skipping prop for ${prop.playerName}`)
      console.error(`   This prop may have been saved with an incorrect gameId`)
      return null
    }
    
    // Verify sport matches
    if (prop.sport && game.sport && prop.sport !== game.sport) {
      console.error(`❌ Sport mismatch for ${prop.playerName}:`)
      console.error(`   Prop sport: ${prop.sport}`)
      console.error(`   Game sport: ${game.sport}`)
      console.error(`   GameId: ${prop.gameId}`)
      console.error(`   Game: ${game.away?.name || 'Unknown'} @ ${game.home?.name || 'Unknown'}`)
      return null
    }
    
    console.log(`✅ Game validated: ${game.away?.name || 'Unknown'} @ ${game.home?.name || 'Unknown'} (${game.sport})`)
    
    // Generate a unique propId - check both 'propId' and 'id' fields
    const propId = prop.propId || prop.id || `prop-${prop.playerName.replace(/\s+/g, '-')}-${prop.type}-${prop.gameId}${parlayId ? '-' + parlayId : '-' + Date.now()}`
    
    // Prefer the score that already cleared a public bar (cache / board).
    // Only recompute when the incoming prop has no finite qualityScore.
    const cachedQuality = Number(prop.qualityScore)
    const qualityScore = Number.isFinite(cachedQuality)
      ? cachedQuality
      : calculateQualityScore({
          probability: prop.probability || 0.5,
          edge: prop.edge || 0,
          confidence: prop.confidence || 'medium'
        })
    
    // Check if validation already exists
    const { data: existing } = await supabase
      .from('PropValidation')
      .select('*')
      .eq('propId', propId)
      .maybeSingle()

    if (shouldRefusePropPredictionWrite(source, existing)) {
      console.warn(`⚠️ recordPropPrediction refused write for ${propId} (source=${source}, existing=${existing?.source}, status=${existing?.status})`)
      return existing || null
    }
    
    const validationData = attachNumBooks({
      propId: propId,
      gameIdRef: prop.gameId,
      playerName: prop.playerName,
      propType: prop.type || 'unknown',
      threshold: prop.threshold || 0,
      prediction: prop.pick || 'over',
      projectedValue: prop.projection || prop.projectedValue || 0,
      confidence: prop.confidence || 'low',
      edge: prop.edge || 0,
      odds: prop.odds || null,
      probability: prop.probability || null,
      qualityScore: qualityScore,
      source: source,
      parlayId: parlayId,
      status: 'pending',
      sport: prop.sport || 'mlb',
      timestamp: new Date().toISOString()
    }, prop)
    
    let result
    if (existing) {
      // Update existing record. Only write numBooks when we actually have one —
      // never overwrite a stored count with null / a guessed value.
      const updatePayload = {
          threshold: validationData.threshold,
          prediction: validationData.prediction,
          projectedValue: validationData.projectedValue,
          confidence: validationData.confidence,
          edge: validationData.edge,
          odds: validationData.odds,
          probability: validationData.probability,
          qualityScore: validationData.qualityScore,
          source: validationData.source,
          parlayId: validationData.parlayId
      }
      const knownBooks = getBookCount(prop)
      if (knownBooks != null) updatePayload.numBooks = knownBooks

      const { data, error } = await supabase
        .from('PropValidation')
        .update(updatePayload)
        .eq('propId', propId)
        .select()
        .single()
      
      if (error) throw error
      result = data
    } else {
      // Create new record
      validationData.id = generateId()
      const { data, error } = await supabase
        .from('PropValidation')
        .insert(validationData)
        .select()
        .single()
      
      if (error) throw error
      result = data
    }
    
    return result;
  } catch (error) {
    console.error('❌ Error recording prop prediction:', error);
    console.error('Prop data:', JSON.stringify(prop, null, 2));
    return null;
  }
}

/**
 * Update a validation record with the actual result
 * @param {string} propId - The prop ID
 * @param {number} actualValue - The actual statistical value
 * @returns {Promise<object>} The updated validation record
 */
export async function updatePropResult(propId, actualValue) {
  try {
    // Find the validation record
    const { data: validation, error: findError } = await supabase
      .from('PropValidation')
      .select('*')
      .eq('propId', propId)
      .maybeSingle()
    
    if (findError) throw findError
    if (!validation) {
      console.warn(`No validation record found for prop ${propId}`);
      return null;
    }
    
    // Determine if the prediction was correct
    let result = 'incorrect';
    if (
      (validation.prediction === 'over' && actualValue > validation.threshold) ||
      (validation.prediction === 'under' && actualValue < validation.threshold)
    ) {
      result = 'correct';
    } else if (actualValue === validation.threshold) {
      result = 'push';
    }
    
    const completedAt = new Date()
    const { data: updated, error: updateError } = await updateWithOptionalAudit(
      (payload) => supabase
        .from('PropValidation')
        .update(payload)
        .eq('id', validation.id)
        .select()
        .single(),
      {
        actualValue,
        result,
        status: 'completed',
        completedAt: completedAt.toISOString(),
        ...propValidationGradeAudit(completedAt, {
          gradedBy: 'system',
          gradeSource: 'update_prop_result',
        }),
      },
    )
    
    if (updateError) throw updateError
    return updated;
  } catch (error) {
    console.error('Error updating prop result:', error);
    return null;
  }
}

/**
 * Paginated fetch of completed PropValidation rows for the general
 * archive. Drops shadow-only rows (tag, no auto-saved).
 * Auto-saved NHL that also carry the shadow tag stay, so tagging does
 * not shift those NHL numbers. Published ROI uses
 * fetchPublishedStatsRecords() instead.
 * @param {object} options
 */
async function fetchCompletedValidations(options = {}) {
    let allValidations = []
    let page = 0
    const pageSize = 1000
    let hasMore = true
    
    while (hasMore) {
      let query = applyPublicArchiveNotesFilter(
        validationReadClient(options)
          .from('PropValidation')
          .select('*')
          .eq('status', 'completed'),
        options,
      )
      
      if (options.propType) {
        query = query.eq('propType', options.propType)
      }
      if (options.sport) {
        query = query.eq('sport', options.sport)
      }
      if (options.confidence) {
        query = query.eq('confidence', options.confidence)
      }
      if (options.days) {
        const cutoff = new Date()
        cutoff.setDate(cutoff.getDate() - options.days)
        query = query.gte('completedAt', cutoff.toISOString())
      }
      if (options.source) {
        query = query.eq('source', options.source)
      }
      if (options.sourceGroup === 'user') {
        query = query.in('source', ['user_saved', 'parlay_leg'])
      } else if (options.sourceGroup === 'system') {
        query = query.eq('source', 'system_generated')
      }
      
      // Stable ordering is REQUIRED for reliable range pagination. Without an
      // explicit ORDER BY, Postgres can return rows in different orders across
      // pages, causing a short page to end the loop early and undercount totals.
      query = query.order('id', { ascending: true })
      
      const start = page * pageSize
      const end = start + pageSize - 1
      query = query.range(start, end)
      
      const { data: pageData, error } = await query
      
      if (error) throw error
      
      if (!pageData || pageData.length === 0) {
        hasMore = false
      } else {
        allValidations = allValidations.concat(pageData)
        if (pageData.length < pageSize) {
          hasMore = false
        }
        page++
      }
    }

  return filterPublicArchiveRows(allValidations, options)
}

/**
 * Completed PropValidation rows that can possibly enter the Published card.
 * SQL applies the locked sport / edge / quality floors so we do not pull the
 * full graded archive (and every column) just to throw most rows away in JS.
 * Juice traps and the American odds band still run in summarizePublishedPicks().
 * This is a Published-only surface: shadow NHL rows are excluded here.
 * @param {object} options
 * @param {number} [options.days]
 */
async function fetchPublishedStatsPages(select, options = {}) {
  let allValidations = []
  let page = 0
  const pageSize = 1000
  let hasMore = true

  while (hasMore) {
    let query = applyShadowPublishedNotesExclusion(
      validationReadClient(options)
        .from('PropValidation')
        .select(select)
        .eq('status', 'completed')
        .in('sport', PUBLISHED_STATS_PREFILTER.sports)
        .eq('source', PUBLISHED_STATS_PREFILTER.source)
        .gt('edge', PUBLISHED_STATS_PREFILTER.edgeGreaterThan)
        .gte('qualityScore', PUBLISHED_STATS_PREFILTER.minQuality)
        .not('propType', 'in', '(moneyline,total,totals,h2h,ml)'),
    ).order('id', { ascending: true })

    if (options.days) {
      const cutoff = new Date()
      cutoff.setDate(cutoff.getDate() - options.days)
      query = query.gte('completedAt', cutoff.toISOString())
    }

    const start = page * pageSize
    const end = start + pageSize - 1
    query = query.range(start, end)

    const { data: pageData, error } = await query

    if (error) throw error

    if (!pageData || pageData.length === 0) {
      hasMore = false
    } else {
      allValidations = allValidations.concat(pageData)
      if (pageData.length < pageSize) {
        hasMore = false
      }
      page++
    }
  }

  return allValidations
}

async function fetchPublishedStatsRecords(options = {}) {
  let rows
  try {
    rows = await fetchPublishedStatsPages(PUBLISHED_CLV_SELECT, options)
  } catch (error) {
    if (!isMissingColumnError(error)) throw error
    rows = await fetchPublishedStatsPages(PUBLISHED_STATS_SELECT, options)
  }
  return withoutShadowPublished(rows)
}

function withPublishedClv(summary, records) {
  return {
    ...summary,
    clv: summarizePublicPublishedClv(records),
  }
}

/**
 * ROI-first stats for the locked Published picks cohort (MLB + NFL + NHL).
 * Time window uses completedAt. SQL + JS both require source=system_generated.
 * Public CLV uses the same Published rows and stored same-line closes.
 * @param {object} options
 * @param {number} [options.days]
 */
export async function getPublishedPicksStats(options = {}) {
  try {
    const validations = await fetchPublishedStatsRecords({
      days: options.days,
      live: options.live,
    })
    return withPublishedClv(summarizePublishedPicks(validations), validations)
  } catch (error) {
    console.error('Error getting published picks stats:', error)
    if (options.throwOnError) throw error
    return withPublishedClv(summarizePublishedPicks([]), [])
  }
}

/**
 * Get validation statistics
 * @param {object} options - Filter options
 * @param {string} options.sport - Filter by sport
 * @param {string} options.propType - Filter by prop type
 * @param {string} options.confidence - Filter by confidence level
 * @param {number} options.days - Only include records completed within this many days
 * @param {number} options.minSample - Minimum sample size for prop type breakdown (default: 0)
 * @param {string} options.source - Filter by source ("user_saved", "parlay_leg", "system_generated")
 * @param {string} options.sourceGroup - Filter by source group ("user" = user_saved+parlay_leg, "system" = system_generated)
 * @returns {Promise<object>} Validation statistics
 */
export async function getValidationStats(options = {}) {
  try {
    const validations = await fetchCompletedValidations(options)
    
    const total = validations?.length || 0
    const correct = validations?.filter(v => v.result === 'correct').length || 0
    const incorrect = validations?.filter(v => v.result === 'incorrect').length || 0
    const pushes = validations?.filter(v => v.result === 'push').length || 0
    const withResults = correct + incorrect
    
    const accuracy = withResults > 0 ? correct / withResults : 0
    
    const validationsWithEdge = validations?.filter(v => v.edge != null && !isNaN(v.edge)) || []
    const avgEdge = validationsWithEdge.length > 0 
      ? validationsWithEdge.reduce((sum, v) => sum + (v.edge || 0), 0) / validationsWithEdge.length 
      : 0
    
    let totalUnits = 0
    let betsWithOdds = 0
    let betsWithoutOdds = 0
    validations?.forEach(v => {
      if (v.result === 'push') return
      totalUnits += unitsFromResult(v.odds, v.result)
      if (detectOddsFormat(v.odds)) betsWithOdds++
      else betsWithoutOdds++
    })
    const roi = withResults > 0 ? totalUnits / withResults : 0
    const units = totalUnits
    
    const byPropType = {}
    const minSample = options.minSample || 0
    validations?.forEach(v => {
      const key = v.sport ? `${v.sport.toUpperCase()} - ${v.propType}` : v.propType
      if (!byPropType[key]) {
        byPropType[key] = { total: 0, correct: 0, incorrect: 0, pushes: 0, sport: v.sport, units: 0 }
      }
      byPropType[key].total++
      if (v.result === 'correct') {
        byPropType[key].correct++
        byPropType[key].units += unitsFromResult(v.odds, 'correct')
      } else if (v.result === 'incorrect') {
        byPropType[key].incorrect++
        byPropType[key].units += unitsFromResult(v.odds, 'incorrect')
      } else if (v.result === 'push') {
        byPropType[key].pushes++
      }
    })
    
    Object.keys(byPropType).forEach(type => {
      const typeStat = byPropType[type]
      const typeWithResults = typeStat.correct + typeStat.incorrect
      typeStat.accuracy = typeWithResults > 0 ? typeStat.correct / typeWithResults : 0
      typeStat.roi = typeWithResults > 0 ? typeStat.units / typeWithResults : 0
      
      const typeValidations = validations.filter(v => {
        const k = v.sport ? `${v.sport.toUpperCase()} - ${v.propType}` : v.propType
        return k === type && impliedProbabilityFromOdds(v.odds) != null
      })
      typeStat.avgImplied = typeValidations.length > 0
        ? typeValidations.reduce((sum, v) => sum + impliedProbabilityFromOdds(v.odds), 0) / typeValidations.length
        : null
    })
    
    // Filter out prop types below minimum sample size
    if (minSample > 0) {
      Object.keys(byPropType).forEach(type => {
        if (byPropType[type].total < minSample) {
          delete byPropType[type]
        }
      })
    }
    
    return {
      total,
      correct,
      incorrect,
      pushes,
      accuracy,
      avgEdge,
      roi,
      units,
      byPropType
    }
  } catch (error) {
    console.error('Error getting validation stats:', error)
    return {
      total: 0,
      correct: 0,
      incorrect: 0,
      pushes: 0,
      accuracy: 0,
      avgEdge: 0,
      roi: 0,
      units: 0,
      byPropType: {}
    }
  }
}

function applyValidationRecordFilters(query, options) {
  if (options.status) {
    query = query.eq('status', options.status)
  } else if (options.excludePending) {
    // Opt-in public reads: serve only the allow-list. Admin update-result
    // omits excludePending so it can still load pending / unlisted rows.
    query = query.in('status', PUBLIC_VALIDATION_STATUSES)
  }
  if (options.propType) {
    query = query.eq('propType', options.propType)
  }
  if (options.sport) {
    query = query.eq('sport', options.sport)
  }
  if (options.result) {
    query = query.eq('result', options.result)
  }
  return query
}

/**
 * Get detailed validation records
 * @param {object} options - Filter options
 * @returns {Promise<Array>} Validation records
 */
export async function getValidationRecords(options = {}) {
  try {
    // If a specific limit is requested, use it directly
    if (options.limit) {
      let query = applyPublicArchiveNotesFilter(
        validationReadClient(options)
          .from('PropValidation')
          .select('*'),
        options,
      )

      query = applyValidationRecordFilters(query, options)
      
      query = query.order('timestamp', { ascending: false }).limit(options.limit)
      
      const { data: validations, error } = await query
      if (error) throw error
      return filterPublicArchiveRows(validations, options)
    }
    
    // Otherwise, fetch ALL using pagination (Supabase has 1000 row limit)
    let allValidations = []
    let page = 0
    const pageSize = 1000
    let hasMore = true
    
    while (hasMore) {
      let query = applyPublicArchiveNotesFilter(
        validationReadClient(options)
          .from('PropValidation')
          .select('*'),
        options,
      )

      query = applyValidationRecordFilters(query, options)
      
      // Secondary order by unique id keeps range pagination stable when many
      // rows share the same timestamp.
      query = query.order('timestamp', { ascending: false }).order('id', { ascending: true })
      
      const start = page * pageSize
      const end = start + pageSize - 1
      query = query.range(start, end)
      
      const { data: pageData, error } = await query
      
      if (error) throw error
      
      if (!pageData || pageData.length === 0) {
        hasMore = false
      } else {
        allValidations = allValidations.concat(pageData)
        if (pageData.length < pageSize) {
          hasMore = false
        }
        page++
      }
    }
    
    return filterPublicArchiveRows(allValidations, options)
  } catch (error) {
    console.error('Error getting validation records:', error)
    return []
  }
}

/**
 * Get validation counts by status and sport using efficient server-side queries
 * @returns {Promise<object>} Counts by status and sport
 */
export async function getValidationCounts(options = {}) {
  try {
    const statuses = ['pending', 'completed', 'needs_review', 'manual_closed']
    const sports = ['nfl', 'nhl', 'mlb']
    const counts = {}

    // Parallel count queries for each status
    const statusPromises = statuses.map(async (s) => {
      const { count } = await applyPublicArchiveNotesFilter(
        validationReadClient(options)
          .from('PropValidation')
          .select('*', { count: 'exact', head: true })
          .eq('status', s),
      )
      counts[s] = count || 0
    })

    // Parallel count queries for pending by sport
    const pendingBySport = {}
    const sportPromises = sports.map(async (sp) => {
      const { count } = await applyPublicArchiveNotesFilter(
        validationReadClient(options)
          .from('PropValidation')
          .select('*', { count: 'exact', head: true })
          .eq('status', 'pending')
          .eq('sport', sp),
      )
      pendingBySport[sp] = count || 0
    })

    // Source counts
    const sources = ['user_saved', 'parlay_leg', 'system_generated']
    const sourceCounts = {}
    const sourcePromises = sources.map(async (src) => {
      const { count } = await applyPublicArchiveNotesFilter(
        validationReadClient(options)
          .from('PropValidation')
          .select('*', { count: 'exact', head: true })
          .eq('source', src),
      )
      sourceCounts[src] = count || 0
    })

    // Total
    const totalPromise = applyPublicArchiveNotesFilter(
      validationReadClient(options)
        .from('PropValidation')
        .select('*', { count: 'exact', head: true }),
    )

    const [, , , totalResult] = await Promise.all([
      Promise.all(statusPromises),
      Promise.all(sportPromises),
      Promise.all(sourcePromises),
      totalPromise
    ])

    counts.total = totalResult.count || 0

    return { counts, pendingBySport, sourceCounts }
  } catch (error) {
    console.error('Error getting validation counts:', error)
    return {
      counts: { pending: 0, completed: 0, needs_review: 0, manual_closed: 0, total: 0 },
      pendingBySport: { nfl: 0, nhl: 0, mlb: 0 },
      sourceCounts: { user_saved: 0, parlay_leg: 0, system_generated: 0 }
    }
  }
}

/**
 * Calculate accuracy by edge percentage
 * @returns {Promise<object>} Accuracy by edge
 */
export async function getAccuracyByEdge(options = {}) {
  try {
    const { data: validations, error } = await applyPublicArchiveNotesFilter(
      validationReadClient(options)
        .from('PropValidation')
        .select('*')
        .eq('status', 'completed'),
    )
    
    if (error) throw error
    const publicRows = filterPublicArchiveRows(validations)
    
    // Group by edge range
    const edgeRanges = {
      '0-1%': { correct: 0, total: 0 },
      '1-2%': { correct: 0, total: 0 },
      '2-3%': { correct: 0, total: 0 },
      '3-4%': { correct: 0, total: 0 },
      '4-5%': { correct: 0, total: 0 },
      '5%+': { correct: 0, total: 0 }
    }
    
    publicRows.forEach(v => {
      const edge = Math.abs(v.edge || 0)
      let range = '5%+'
      
      if (edge < 0.01) range = '0-1%'
      else if (edge < 0.02) range = '1-2%'
      else if (edge < 0.03) range = '2-3%'
      else if (edge < 0.04) range = '3-4%'
      else if (edge < 0.05) range = '4-5%'
      
      edgeRanges[range].total++
      if (v.result === 'correct') edgeRanges[range].correct++
    })
    
    // Calculate accuracy for each range
    Object.keys(edgeRanges).forEach(range => {
      const rangeStat = edgeRanges[range]
      rangeStat.accuracy = rangeStat.total > 0 ? rangeStat.correct / rangeStat.total : 0
    })
    
    return edgeRanges
  } catch (error) {
    console.error('Error calculating accuracy by edge:', error)
    return {}
  }
}

/**
 * Get the most accurate prop types
 * @param {number} limit - Maximum number of prop types to return
 * @returns {Promise<Array>} Most accurate prop types
 */
export async function getMostAccuratePropTypes(limit = 5, options = {}) {
  try {
    const stats = await getValidationStats(options)
    
    // Convert byPropType to array and sort by accuracy
    const propTypes = Object.keys(stats.byPropType).map(type => ({
      type,
      ...stats.byPropType[type]
    }))
    
    // Sort by accuracy (descending) and filter to props with at least 10 samples
    const sortedPropTypes = propTypes
      .filter(p => p.total >= 10)
      .sort((a, b) => b.accuracy - a.accuracy)
    
    return sortedPropTypes.slice(0, limit)
  } catch (error) {
    console.error('Error getting most accurate prop types:', error)
    return []
  }
}

function storedAmericanOdds(odds) {
  const american = toAmericanOdds(odds)
  if (american == null || !Number.isFinite(american)) return null
  return Math.round(american)
}

function gameLineType(line) {
  const raw = String(line?.type || line?.propType || '').toLowerCase()
  if (raw === 'total' || raw === 'totals') return 'total'
  return 'moneyline'
}

function isShadowGameLinePersist(line) {
  if (!line || typeof line !== 'object') return false
  if (line.shadow === true) return true
  return String(line.sport || '').toLowerCase() === 'nhl'
}

function gameLinePersistNotes(existingNotes, line) {
  if (isShadowGameLinePersist(line)) {
    return withAppendedNoteTokens(
      gameLineShadowPersistNotes(existingNotes, line),
      line?.availabilityFlags,
    )
  }
  let notes = withPreservedCohortNotes(existingNotes, SIDES_TOTALS_COHORT_TAG)
  return withAppendedNoteTokens(notes, line?.availabilityFlags)
}

/**
 * Save a qualifying ML / game-total pick onto the sides & totals track.
 * Distinct source so Published props ROI never absorbs the row.
 * Reuses PropValidation — no new odds fetch. NHL rows are recorded
 * privately (shadow notes) and stay off public boards.
 */
export async function recordGameLinePrediction(line) {
  try {
    if (!line?.gameId) return null
    if (!isRecordedGameLineSport(line.sport)) return null
    const shadow = isShadowGameLinePersist(line)
    if (!shadow && isPublishedGameLineSport(line.sport)) {
      if (!publicEligibilityAllows(line)) return null
      if (String(line.sport || '').toLowerCase() === 'nfl' && line.eligibleForPublic !== true) {
        return null
      }
    }
    const propId = shadow ? gameLineShadowPropId(line) : gameLinePropId(line)
    const propType = gameLineType(line)
    const qualityScore = calculateQualityScore({
      probability: line.probability || 0.5,
      edge: line.edge || 0,
      confidence: line.confidence || 'medium',
    })

    const { existing, extras } = await findExistingGameLineRow(propId, line, { shadow, propType })

    const writePlan = gameLineValidationWritePlan(existing)
    if (writePlan === 'skip') {
      await voidDuplicateShadowGameLines(extras, existing?.propId || propId)
      return existing
    }
    // Freeze the recorded side/odds/line at kickoff or once a close is
    // stamped — same lock as Published props. persistGameLines does not
    // attach closes; capture-published-closes does that in the close window.
    if (writePlan === 'update' && existing && shouldLockPublishedRecordedPrice(existing, {
      date: line.gameTime || line.date || line.gameDate,
      status: line.status || line.gameStatus,
    })) {
      await voidDuplicateShadowGameLines(extras, existing.propId || propId)
      return existing
    }

    const payload = attachEntryLadder(attachEntryBook(attachNumBooks({
      propId,
      gameIdRef: line.gameId,
      playerName: gameLineLabel(line),
      propType,
      threshold: propType === 'total' ? (Number(line.threshold) || 0) : 0,
      prediction: String(line.pick || line.prediction || '').toLowerCase() || (propType === 'total' ? 'over' : String(line.pick || '')),
      projectedValue: line.probability || 0,
      confidence: line.confidence || 'medium',
      edge: line.edge || 0,
      odds: storedAmericanOdds(line.odds),
      probability: line.probability || null,
      qualityScore,
      source: GAME_LINE_SOURCE,
      parlayId: null,
      status: 'pending',
      sport: line.sport || 'mlb',
      timestamp: new Date().toISOString(),
      notes: gameLinePersistNotes(existing?.notes, line),
    }, line), line), line)

    if (propType === 'moneyline') {
      payload.prediction = String(line.pick || line.team || '').toUpperCase()
    }

    if (writePlan === 'update' && existing) {
      const { data, error } = await writePropValidationExtras(
        (body) => supabase
          .from('PropValidation')
          .update(body)
          .eq('id', existing.id)
          .select()
          .single(),
        {
          propId,
          threshold: payload.threshold,
          prediction: payload.prediction,
          projectedValue: payload.projectedValue,
          confidence: payload.confidence,
          edge: payload.edge,
          odds: payload.odds,
          probability: payload.probability,
          qualityScore: payload.qualityScore,
          source: GAME_LINE_SOURCE,
          notes: gameLinePersistNotes(existing.notes, line),
          ...(payload.entryBook ? { entryBook: payload.entryBook } : {}),
          ...(payload.entryBestOdds != null ? { entryBestOdds: payload.entryBestOdds } : {}),
          ...(payload.entryBestBook ? { entryBestBook: payload.entryBestBook } : {}),
          ...(payload.entryMedianOdds != null ? { entryMedianOdds: payload.entryMedianOdds } : {}),
          ...(payload.entryOppBestOdds != null ? { entryOppBestOdds: payload.entryOppBestOdds } : {}),
          ...(payload.entryOppMedianOdds != null ? { entryOppMedianOdds: payload.entryOppMedianOdds } : {}),
          ...(payload.entryLadderNumBooks != null ? { entryLadderNumBooks: payload.entryLadderNumBooks } : {}),
          ...(payload.entryLadderCapturedAt ? { entryLadderCapturedAt: payload.entryLadderCapturedAt } : {}),
        },
      )
      if (error) throw error
      await voidDuplicateShadowGameLines(extras, data?.propId || propId)
      return data
    }

    payload.id = generateId()
    const { data, error } = await writePropValidationExtras(
      (body) => supabase.from('PropValidation').insert(body).select().single(),
      payload,
    )
    if (error) throw error
    await voidDuplicateShadowGameLines(extras, data?.propId || propId)
    return data
  } catch (error) {
    console.error('Error recording game line:', error)
    return null
  }
}

function publishedIdentityMatch(row, fields) {
  return String(row?.gameIdRef || '') === String(fields.gameIdRef)
    && String(row?.playerName || '') === String(fields.playerName)
    && String(row?.propType || '').toLowerCase() === String(fields.propType || '').toLowerCase()
    && Number(row?.threshold) === Number(fields.threshold)
    && String(row?.prediction || '').toLowerCase() === String(fields.prediction || '').toLowerCase()
}

/**
 * Opposite-side guard for Published persist. Only non-shadow
 * cohort:published rows may block. Auto-save tier / shadow rows must
 * not prevent a later Published insert. Limit is high so a book-shopped
 * group cannot hide the published row past a cap of 10.
 */
export async function findOppositePublishedValidation(fields) {
  const { data: matches, error } = await supabase
    .from('PropValidation')
    .select('*')
    .eq('gameIdRef', fields.gameIdRef)
    .eq('playerName', fields.playerName)
    .eq('propType', fields.propType)
    .eq('threshold', fields.threshold)
    .eq('source', PUBLISHED_STATS_PREFILTER.source)
    .ilike('notes', `%${PUBLISHED_COHORT_TAG}%`)
    .limit(500)

  if (error) throw error
  return (matches || []).find((row) => (
    isPublishedCohort(row)
    && !isShadowPublishedCohort(row)
    && isOppositePlayerPropSide(row, fields)
  )) || null
}

async function findExistingPublishedValidation(fields) {
  const { data: byPropId, error: byIdError } = await supabase
    .from('PropValidation')
    .select('*')
    .eq('propId', fields.propId)
    .maybeSingle()

  if (byIdError) throw byIdError
  if (byPropId) return byPropId

  const { data: matches, error } = await supabase
    .from('PropValidation')
    .select('*')
    .eq('gameIdRef', fields.gameIdRef)
    .eq('playerName', fields.playerName)
    .eq('propType', fields.propType)
    .eq('threshold', fields.threshold)
    .eq('prediction', fields.prediction)
    .eq('source', PUBLISHED_STATS_PREFILTER.source)
    .eq('status', 'pending')
    .limit(5)

  if (error) throw error
  return (matches || []).find((row) => publishedIdentityMatch(row, fields)) || null
}

/**
 * Persist one Published-eligible player prop so morning validate:all
 * can grade it. Uses the cache fields that cleared the bar. Never writes
 * game lines or edge-0 juice props. Leaves completed rows alone.
 * Never adopts a pending row whose source is not system_generated
 * (skip, not a second propId — the column is unique).
 */
export async function recordPublishedEligibleProp(prop) {
  try {
    const fields = toPublishedValidationFields(prop)
    if (!fields) return null

    const { data: game, error: gameError } = await supabase
      .from('Game')
      .select('id, sport, status, date')
      .eq('id', fields.gameIdRef)
      .maybeSingle()

    if (gameError) throw gameError
    if (!game) {
      console.warn(`recordPublishedEligibleProp: game ${fields.gameIdRef} not found — skip ${fields.playerName}`)
      return null
    }

    const existing = await findExistingPublishedValidation(fields)
    const plan = publishedValidationWritePlan(existing)
    if (plan === 'skip' || plan === 'skip_shadow') return existing
    if (plan === 'insert') {
      const opposite = await findOppositePublishedValidation(fields)
      if (opposite) {
        console.warn(
          `recordPublishedEligibleProp: skip ${fields.prediction} ${fields.playerName} `
          + `${fields.propType} ${fields.threshold} — opposite side already recorded`,
        )
        return null
      }
    }
    if (plan === 'skip_foreign') {
      console.warn(
        `recordPublishedEligibleProp: skip foreign source ${existing?.source} for ${fields.propId} — will not adopt or relabel`,
      )
      return null
    }

    if (plan === 'update') {
      const patch = publishedValidationUpdateFields(existing, fields, game)
      const { data, error } = await writePropValidationExtras(
        (row) => supabase.from('PropValidation').update(row).eq('id', existing.id).select().single(),
        patch,
      )
      if (error) throw error
      return data
    }

    const payload = {
      ...fields,
      id: generateId(),
      timestamp: new Date().toISOString(),
      notes: publishedPersistNotes(existing?.notes, fields.notes),
    }
    const { data, error } = await writePropValidationExtras(
      (row) => supabase.from('PropValidation').insert(row).select().single(),
      payload,
    )
    if (error) throw error
    return data
  } catch (error) {
    console.error('Error recording Published prop:', error)
    return null
  }
}

/**
 * Record every Published-eligible cache / board row. Idempotent.
 * Does not fetch odds. Does not grade — validate:all does that later.
 *
 * MLB rows require `options.mlbGate` (games + confirmed lineups + now)
 * and must be inside the 90-minute pre-first-pitch window. Morning
 * persist / odds-fetch omit the gate, so MLB is skipped there.
 * NFL and NHL also require an ESPN event/team roster hit:
 * skip FA / IR / out / off-roster players, and skip if the roster
 * cannot be fetched. No Odds API.
 */
export async function persistPublishedEligibleProps(props, options = {}) {
  const rows = Array.isArray(props) ? props.filter((prop) => isPublishedEligibleProp(prop)) : []
  const rosterGuard = options.guardPropsByEventRoster || guardPropsByEventRoster
  const guardResult = await rosterGuard(rows, {
    sports: PUBLISHED_ROSTER_GUARD_SPORTS,
    supabase,
    loadGame: options.loadGame,
    fetchImpl: options.fetchImpl,
    sleepImpl: options.sleepImpl,
    nowImpl: options.nowImpl,
    retryMs: options.retryMs,
    retryMaxMs: options.retryMaxMs,
    cache: options.rosterCache,
    rosterCache: options.rosterCache,
    pace: options.rosterPace,
    rosterPace: options.rosterPace,
    log: options.log,
  })
  let kept = filterOppositePlayerPropSides(guardResult.kept || [])
  const stats = guardResult.rosterOutage != null
    ? guardResult
    : summarizeRosterGuard(guardResult)
  logRosterGuardSummary(stats, {
    log: options.log || console.log,
    error: options.error || console.error,
    label: 'published',
  })
  const injuryFilter = options.applyInjuryAvailability || applyInjuryAvailability
  const snapshot = options.injurySnapshot !== undefined
    ? options.injurySnapshot
    : await loadInjurySnapshot({
      supabase,
      log: { log: options.log || console.log, warn: options.log || console.warn },
    })
  const injuryResult = injuryFilter(kept, snapshot, {
    log: { log: options.log || console.log, warn: options.log || console.warn },
  })
  if (injuryResult.skipped?.length) {
    (options.log || console.log)(
      `📌 Injury/starter: skipped ${injuryResult.skipped.length} prop(s)`,
    )
  }
  kept = injuryResult.kept || kept
  const oppositeRows = await loadOppositePropCacheRows(kept)
  kept = kept.map((prop) => attachOppositeQuotesToProp(prop, oppositeRows))
  const saved = []
  let skippedMlb = 0
  for (const prop of kept) {
    if (isMlbSport(prop.sport)) {
      const decision = mlbPublishedRecordDecision(prop, options.mlbGate || {})
      if (!decision.record) {
        skippedMlb += 1
        continue
      }
    }
    const row = await recordPublishedEligibleProp(prop)
    if (row) saved.push(row)
  }
  if (skippedMlb > 0) {
    console.log(`📌 Published: skipped ${skippedMlb} MLB prop(s) (lineup window / unconfirmed)`)
  }
  return withRosterGuardMeta(saved, {
    ...stats,
    sport: PUBLISHED_ROSTER_GUARD_SPORTS[0],
  })
}

function oppositeCacheRowRecency(row) {
  const quoteAt = Date.parse(row?.quoteUpdatedAt || '')
  if (Number.isFinite(quoteAt)) return quoteAt
  const fetchedAt = Date.parse(row?.fetchedAt || '')
  return Number.isFinite(fetchedAt) ? fetchedAt : 0
}

export function isFreshOppositeCacheRow(row, now = new Date()) {
  if (!row || isStalePropCacheRow(row)) return false
  if (row.expiresAt == null || row.expiresAt === '') return true
  const exp = Date.parse(row.expiresAt)
  if (!Number.isFinite(exp)) return true
  return exp >= new Date(now).getTime()
}

function oppositeCacheRowMatchesProp(row, prop, oppId, oppPick) {
  if (oppId && String(row.propId) === String(oppId)) return true
  if (!oppPick) return false
  return String(row.gameId || '') === String(prop.gameId || prop.gameIdRef || '')
    && String(row.playerName || '') === String(prop.playerName || '')
    && Number(row.threshold) === Number(prop.threshold)
    && String(row.pick || '').toLowerCase().trim() === oppPick
    && String(row.type || row.propType || '') === String(prop.type || prop.propType || '')
}

export function attachOppositeQuotesToProp(prop, cacheRows, now = new Date()) {
  if (!prop || typeof prop !== 'object') return prop
  const oppId = oppositePlayerPropCacheId(prop)
  const oppPick = oppositePropPick(prop.pick || prop.prediction)
  const rows = Array.isArray(cacheRows) ? cacheRows : []
  const matches = rows.filter((row) => (
    isFreshOppositeCacheRow(row, now) && oppositeCacheRowMatchesProp(row, prop, oppId, oppPick)
  ))
  if (!matches.length) return prop
  const propIdHits = oppId
    ? matches.filter((row) => String(row.propId) === String(oppId))
    : []
  const pool = (propIdHits.length ? propIdHits : matches)
    .slice()
    .sort((a, b) => oppositeCacheRowRecency(b) - oppositeCacheRowRecency(a))
  const match = pool[0]
  return {
    ...prop,
    oppositeQuotes: match.quotes,
    oppositeOdds: match.odds,
    oppQuotes: match.quotes,
  }
}

async function loadOppositePropCacheRows(props) {
  const rows = Array.isArray(props) ? props : []
  const gameIds = [...new Set(rows.map((prop) => prop.gameId || prop.gameIdRef).filter(Boolean))]
  const names = [...new Set(rows.map((prop) => prop.playerName).filter(Boolean))]
  if (!gameIds.length || !names.length) return []
  try {
    const now = new Date().toISOString()
    const loaded = []
    for (const chunk of chunkIds(gameIds)) {
      const page = await paginateSupabaseSelect(() => (
        supabase
          .from('PlayerPropCache')
          .select('propId, quotes, odds, bookmaker, numBooks, quoteUpdatedAt, fetchedAt, playerName, type, threshold, pick, gameId, isStale, expiresAt')
          .in('gameId', chunk)
          .in('playerName', names)
          .eq('isStale', false)
          .gte('expiresAt', now)
          .order('id', { ascending: true })
      ))
      if (page.error) return []
      loaded.push(...(page.rows || []))
    }
    return omitStalePropCacheRows(loaded)
  } catch {
    return []
  }
}

async function fetchPublishedEligibleCacheRows(sports) {
  const now = new Date().toISOString()
  return supabase
    .from('PlayerPropCache')
    .select('*')
    .in('sport', sports)
    .eq('isStale', false)
    .gte('expiresAt', now)
    .gt('edge', PUBLISHED_STATS_PREFILTER.edgeGreaterThan)
    .gte('qualityScore', PUBLISHED_STATS_PREFILTER.minQuality)
    .order('edge', { ascending: false })
    .limit(400)
}

/**
 * Sweep PlayerPropCache for Published-eligible MLB / NFL / NHL props
 * (MLB still needs mlbGate). Morning ops / odds-fetch call this
 * without a gate, so MLB waits for `record:mlb-window`. NFL and NHL
 * still record games that already started today. No Odds API.
 *
 * New NHL rows take the public persist path (`cohort:published`).
 * Historical `cohort:shadow-published` NHL rows are left unchanged —
 * publishedValidationWritePlan returns skip_shadow. There is no
 * shadow writer anymore; new NHL cannot be tagged shadow-published.
 */
export async function persistPublishedEligibleFromCache(options = {}) {
  if (!isSupabaseAdminConfigured()) return []
  const shared = withSharedRosterGuard(options)
  let published = withRosterGuardMeta([], summarizeRosterGuard({}))
  const { data, error } = await fetchPublishedEligibleCacheRows(
    PUBLISHED_STATS_PREFILTER.sports,
  )

  if (error) {
    console.error('persistPublishedEligibleFromCache:', error)
  } else {
    published = await persistPublishedEligibleProps(omitStalePropCacheRows(data), shared)
  }
  const statusLog = options.log || console.log
  logRosterGuardSummary(published.rosterGuard, {
    log: statusLog,
    error: options.error || console.error,
    label: 'published',
  })
  statusLog(formatRosterGuardStatusLine(published.rosterGuard))
  return published
}

/**
 * Persist + grade. Closes are attached later by capture-published-closes
 * in the close window so a morning record cannot freeze a leftover
 * clvclose row as the pick's lock.
 */
export async function persistGameLines(lines, options = {}) {
  const rows = Array.isArray(lines) ? lines : []
  const snapshot = options.injurySnapshot !== undefined
    ? options.injurySnapshot
    : await loadInjurySnapshot({
      supabase,
      log: { log: options.log || console.log, warn: options.log || console.warn },
    })
  const injuryFilter = options.applyInjuryAvailability || applyInjuryAvailability
  const flagged = injuryFilter(rows, snapshot, {
    log: { log: options.log || console.log, warn: options.log || console.warn },
  }).kept || rows
  const saved = []
  for (const line of flagged) {
    const row = await recordGameLinePrediction(line)
    if (row) saved.push(row)
  }
  let graded = []
  try {
    graded = await gradePendingGameLines() || []
  } catch (error) {
    console.error('Error grading pending sides & totals:', error)
  }
  saved.graded = graded
  return saved
}

async function loadPendingShadowGameLineSiblings(line, propType) {
  const { data: matches, error } = await supabase
    .from('PropValidation')
    .select('*')
    .eq('source', GAME_LINE_SOURCE)
    .eq('gameIdRef', line.gameId)
    .eq('propType', propType)
    .eq('sport', String(line.sport || '').toLowerCase())
    .eq('status', 'pending')
    .limit(50)
  if (error) throw error
  return matches || []
}

async function findExistingGameLineRow(propId, line, { shadow, propType }) {
  const { data: byPropId, error: byIdError } = await supabase
    .from('PropValidation')
    .select('*')
    .eq('propId', propId)
    .maybeSingle()
  if (byIdError) throw byIdError
  if (!shadow) return { existing: byPropId || null, extras: [] }

  const pending = await loadPendingShadowGameLineSiblings(line, propType)
  if (byPropId) {
    return {
      existing: byPropId,
      extras: pending.filter((row) => (
        row.id !== byPropId.id && isReusableShadowGameLineRow(row, line)
      )),
    }
  }

  const { survivor, extras } = chooseShadowGameLineSurvivor(pending, line)
  return { existing: survivor, extras }
}

async function voidDuplicateShadowGameLines(extras, keptPropId) {
  for (const row of extras || []) {
    if (!row?.id) continue
    const { error } = await supabase
      .from('PropValidation')
      .update(duplicateShadowGameLineVoidPatch(row, keptPropId))
      .eq('id', row.id)
    if (error) {
      console.error('Error voiding duplicate game-line shadow', row.id, error)
    }
  }
}

/**
 * Grade pending game-line rows from Game scores already in the DB.
 * No Odds API call.
 */
export async function gradePendingGameLines() {
  const { rows: pending, error } = await fetchPendingGameLines()
  if (error) throw error
  if (!pending || pending.length === 0) return []

  const gameIds = [...new Set(pending.map((row) => row.gameIdRef).filter(Boolean))]
  if (gameIds.length === 0) return []

  const { data: games } = await supabase
    .from('Game')
    .select(`
      id, status, date, homeScore, awayScore, sport,
      home:Team!Game_homeId_fkey(abbr),
      away:Team!Game_awayId_fkey(abbr)
    `)
    .in('id', gameIds)

  const gamesMap = {}
  for (const game of games || []) gamesMap[game.id] = game

  const graded = []
  for (const row of pending) {
    const game = gamesMap[row.gameIdRef]
    // Leave legacy NHL game_line rows pending. A void pass would write the
    // DB and needs owner approval — not implemented here.
    if (isLegacyNhlModelRecord({ ...row, sport: row.sport || game?.sport })) {
      continue
    }
    if (!game) continue

    const settlement = planGameLineSettlement(game, { recordedAt: row.timestamp })
    if (settlement.action === 'needs_review') {
      const reviewedAt = new Date()
      const reviewNote = settlement.reason === 'recorded_after_final'
        ? `Pick recorded after game already finished (${game.id})`
        : `Hold timeout — game still ${game.status || 'postponed'} after 7 days`
      const { data, error: updateError } = await updateWithOptionalAudit(
        (payload) => supabase
          .from('PropValidation')
          .update(payload)
          .eq('id', row.id)
          .select()
          .single(),
        {
          status: 'needs_review',
          notes: withAppendedCohortTag(
            withAppendedCohortTag(row.notes, SIDES_TOTALS_COHORT_TAG),
            reviewNote,
          ),
          completedAt: reviewedAt.toISOString(),
          ...propValidationGradeAudit(reviewedAt, {
            gradedBy: 'system',
            gradeSource: 'grade_pending_game_lines',
          }),
        },
      )
      if (updateError) {
        console.error('Error marking game line needs_review', row.id, updateError)
        continue
      }
      graded.push(data)
      continue
    }
    if (settlement.action === 'void') {
      const completedAt = new Date()
      const voidPatch = voidPropValidationPatch(completedAt, game, 'game_line')
      const { data, error: updateError } = await updateWithOptionalAudit(
        (payload) => supabase
          .from('PropValidation')
          .update(payload)
          .eq('id', row.id)
          .select()
          .single(),
        {
          ...voidPatch,
          notes: withAppendedCohortTag(
            withAppendedCohortTag(row.notes, SIDES_TOTALS_COHORT_TAG),
            voidPatch.notes,
          ),
          ...propValidationGradeAudit(completedAt, {
            gradedBy: 'system',
            gradeSource: 'grade_pending_game_lines',
          }),
        },
      )
      if (updateError) {
        console.error('Error voiding cancelled game line', row.id, updateError)
        continue
      }
      graded.push(data)
      continue
    }

    if (settlement.action !== 'grade') continue
    const outcome = gradeGameLineFromScores(row, game)
    if (!outcome) continue

    const completedAt = new Date()
    const { data, error: updateError } = await updateWithOptionalAudit(
      (payload) => supabase
        .from('PropValidation')
        .update(payload)
        .eq('id', row.id)
        .select()
        .single(),
      {
        actualValue: outcome.actualValue,
        result: outcome.result,
        status: 'completed',
        completedAt: completedAt.toISOString(),
        notes: withAppendedCohortTag(
          withAppendedCohortTag(row.notes, SIDES_TOTALS_COHORT_TAG),
          'graded from final score',
        ),
        ...propValidationGradeAudit(completedAt, {
          gradedBy: 'system',
          gradeSource: 'grade_pending_game_lines',
        }),
      },
    )

    if (updateError) {
      console.error('Error grading game line', row.id, updateError)
      continue
    }
    graded.push(data)
  }
  return graded
}

async function fetchSidesTotalsRecords(options = {}) {
  let query = applyShadowPublishedNotesExclusion(
    validationReadClient(options)
      .from('PropValidation')
      .select('*')
      .eq('status', 'completed')
      .eq('source', GAME_LINE_SOURCE)
      .in('sport', PUBLISHED_STATS_PREFILTER.sports)
      .gt('edge', 0),
  ).order('id', { ascending: true }).limit(2000)

  if (options.days) {
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() - options.days)
    query = query.gte('completedAt', cutoff.toISOString())
  }

  const { data, error } = await query
  if (error) throw error
  return data || []
}

/**
 * Separate sides & totals record. Not folded into Published props ROI.
 * Honest zeros when the sample is still empty.
 */
export async function getSidesTotalsStats(options = {}) {
  try {
    const records = await fetchSidesTotalsRecords(options)
    return summarizeSidesTotals(records)
  } catch (error) {
    console.error('Error getting sides & totals stats:', error)
    if (options.throwOnError) throw error
    return summarizeSidesTotals([])
  }
}

/**
 * Get the most profitable prop types
 * @param {number} limit - Maximum number of prop types to return
 * @returns {Promise<Array>} Most profitable prop types
 */
export async function getMostProfitablePropTypes(limit = 5, options = {}) {
  try {
    const stats = await getValidationStats(options)
    
    // Convert byPropType to array and sort by ROI
    const propTypes = Object.keys(stats.byPropType).map(type => ({
      type,
      ...stats.byPropType[type]
    }))
    
    // Sort by ROI (descending) and filter to props with at least 10 samples
    const sortedPropTypes = propTypes
      .filter(p => p.total >= 10)
      .sort((a, b) => b.roi - a.roi)
    
    return sortedPropTypes.slice(0, limit)
  } catch (error) {
    console.error('Error getting most profitable prop types:', error)
    return []
  }
}
