/**
 * Live ESPN NFL starters for game-details "Starting Lineups".
 *
 * Endpoints (current season; no hardcoded year):
 *   Roster — names, jersey, experience, injury:
 *     GET https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/{espnTeamId}/roster
 *   Depth chart — starter order by position (names + injuries inline):
 *     GET https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/{espnTeamId}/depthcharts
 *
 * sports.core.api.espn.com/.../teams/{id}/depthcharts also exists but only
 * returns athlete `$ref`s (no display names or injuries), so this path uses
 * the site.api depthcharts payload.
 *
 * Caching: in-memory TTL per ESPN team id (default 45 minutes) plus Next
 * `fetch` revalidate of the same window. Failures are cached briefly (60s)
 * so a timeout does not hammer ESPN, then retried.
 *
 * Never reads NFLRosterEntry. If ESPN fails or times out, callers must show
 * "Lineups unavailable right now" — do not fall back to the stored snapshot.
 */

import { resolveEspnTeamId } from './event-roster-eligibility.js'

export const ESPN_SITE_NFL =
  'https://site.api.espn.com/apis/site/v2/sports/football/nfl'

export const ESPN_STARTERS_TTL_MS = 45 * 60 * 1000
export const ESPN_STARTERS_REVALIDATE_SECONDS = 45 * 60
export const ESPN_STARTERS_TIMEOUT_MS = 8000
export const ESPN_STARTERS_FAILURE_TTL_MS = 60 * 1000
export const ESPN_STARTERS_USER_AGENT = 'OddsOnDeck/1.0'
export const LINEUPS_UNAVAILABLE_MESSAGE = 'Lineups unavailable right now'

/** Offense + K slots requested for game details. Defense is first of each chart key. */
export const OFFENSE_STARTER_SLOTS = Object.freeze([
  { keys: ['qb'], position: 'QB' },
  { keys: ['rb'], position: 'RB' },
  { keys: ['wr1'], position: 'WR1' },
  { keys: ['wr2'], position: 'WR2' },
  { keys: ['wr3'], position: 'WR3' },
  { keys: ['te'], position: 'TE' },
])

export const SPECIAL_STARTER_SLOTS = Object.freeze([
  { keys: ['pk', 'k'], position: 'K' },
])

export const DEFENSE_STARTER_SLOTS = Object.freeze([
  { keys: ['lde'] },
  { keys: ['nt', 'ldt'] },
  { keys: ['rdt'] },
  { keys: ['rde'] },
  { keys: ['wlb'] },
  { keys: ['lilb', 'mlb'] },
  { keys: ['rilb'] },
  { keys: ['slb'] },
  { keys: ['lcb'] },
  { keys: ['ss'] },
  { keys: ['fs'] },
  { keys: ['rcb'] },
  { keys: ['nb'] },
])

const defaultCache = new Map()

export function espnNflRosterUrl(espnTeamId) {
  return `${ESPN_SITE_NFL}/teams/${espnTeamId}/roster`
}

export function espnNflDepthChartUrl(espnTeamId) {
  return `${ESPN_SITE_NFL}/teams/${espnTeamId}/depthcharts`
}

export function mapNflTeamToEspnId(team) {
  if (team == null || team === '') return null
  if (typeof team === 'string' || typeof team === 'number') {
    return resolveEspnTeamId('nfl', { id: String(team) })
      || resolveEspnTeamId('nfl', { abbr: String(team) })
  }
  return resolveEspnTeamId('nfl', team)
}

export function clearLiveStarterCache(cache = defaultCache) {
  cache.clear()
}

function nowMs(nowImpl) {
  return typeof nowImpl === 'function' ? nowImpl() : Date.now()
}

function cacheGet(cache, key, now) {
  if (!cache?.has(key)) return undefined
  const entry = cache.get(key)
  if (!entry || entry.expiresAt <= now) {
    cache.delete(key)
    return undefined
  }
  return entry.value
}

function cacheSet(cache, key, value, now, ttlMs) {
  if (!cache) return
  cache.set(key, { value, expiresAt: now + ttlMs })
}

function compactStatus(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[/_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function statusTokens(status) {
  if (status == null || status === '') return []
  if (typeof status === 'string' || typeof status === 'number') {
    const token = compactStatus(status)
    return token ? [token, token.replace(/\s+/g, '')] : []
  }
  if (typeof status !== 'object') return []
  const tokens = []
  for (const value of [status.abbreviation, status.name, status.type, status.description, status.status]) {
    if (value == null || value === '') continue
    if (typeof value === 'object') tokens.push(...statusTokens(value))
    else {
      const token = compactStatus(value)
      if (token) tokens.push(token, token.replace(/\s+/g, ''))
    }
  }
  return tokens
}

const HEALTHY_STATUS = new Set(['', 'healthy', 'active', 'act', 'probable'])

/**
 * Canonical injury label for the lineup card: ir / out / questionable /
 * doubtful / pup / nfi / suspended / healthy. Unknown tokens pass through.
 */
export function normalizeEspnInjuryStatus(status) {
  const tokens = statusTokens(status)
  for (const token of tokens) {
    if (HEALTHY_STATUS.has(token)) continue
    if (token === 'ir' || token.endsWith(' ir') || token.includes('injuredreserve') || token.includes('injured reserve')) return 'ir'
    if (token === 'o' || token === 'out' || token.endsWith(' out')) return 'out'
    if (token === 'q' || token === 'questionable') return 'questionable'
    if (token === 'd' || token === 'doubtful') return 'doubtful'
    if (token === 'pup' || token.includes('physicallyunable') || token.includes('physical unable')) return 'pup'
    if (token === 'nfi' || token.includes('nonfootballinjury') || token.includes('non football injury')) return 'nfi'
    if (token.includes('suspend')) return 'suspended'
    if (token === 'daytoday' || token === 'dtd' || token === 'day to day') return 'questionable'
  }
  return 'healthy'
}

export function athleteInjuryStatus(athlete) {
  const injuries = Array.isArray(athlete?.injuries) ? athlete.injuries : []
  for (const injury of injuries) {
    const fromInjury = normalizeEspnInjuryStatus(injury)
    if (fromInjury !== 'healthy') return fromInjury
    const fromStatus = normalizeEspnInjuryStatus(injury?.status)
    if (fromStatus !== 'healthy') return fromStatus
    const fromType = normalizeEspnInjuryStatus(injury?.type)
    if (fromType !== 'healthy') return fromType
  }
  return normalizeEspnInjuryStatus(athlete?.status)
}

export function indexEspnRosterById(payload) {
  const byId = new Map()
  const groups = Array.isArray(payload?.athletes) ? payload.athletes : []
  for (const group of groups) {
    const items = Array.isArray(group?.items)
      ? group.items
      : Array.isArray(group?.athletes)
        ? group.athletes
        : []
    for (const athlete of items) {
      const id = athlete?.id != null ? String(athlete.id) : ''
      if (id) byId.set(id, athlete)
    }
  }
  return byId
}

function depthChartItems(payload) {
  if (Array.isArray(payload?.depthchart)) return payload.depthchart
  if (Array.isArray(payload?.items)) return payload.items
  return []
}

function positionsMap(chart) {
  return chart?.positions && typeof chart.positions === 'object' ? chart.positions : {}
}

function findChart(items, predicate) {
  return items.find((chart) => predicate(positionsMap(chart))) || null
}

function positionBlock(positions, key) {
  if (!positions || !key) return null
  return positions[key] || positions[String(key).toLowerCase()] || positions[String(key).toUpperCase()] || null
}

function firstAthletes(block, count = 1) {
  const athletes = Array.isArray(block?.athletes) ? block.athletes : []
  return athletes.slice(0, count)
}

function slotPositionLabel(slot, block, key) {
  if (slot.position) return slot.position
  const abbr = block?.position?.abbreviation || block?.position?.displayName
  if (abbr) return String(abbr).toUpperCase()
  return String(key || '').toUpperCase()
}

function pickSlots(positions, slots) {
  const picked = []
  if (!positions) return picked
  for (const slot of slots) {
    for (const key of slot.keys) {
      const block = positionBlock(positions, key)
      if (!block) continue
      const athletes = firstAthletes(block, slot.count || 1)
      if (!athletes.length) continue
      for (const athlete of athletes) {
        picked.push({
          athlete,
          position: slotPositionLabel(slot, block, key),
        })
      }
      break
    }
  }
  return picked
}

function jerseyNumber(athlete) {
  const raw = athlete?.jersey ?? athlete?.jerseyNumber ?? athlete?.displayJersey
  if (raw == null || raw === '') return null
  const parsed = Number.parseInt(String(raw).replace(/^#/, ''), 10)
  return Number.isFinite(parsed) ? parsed : String(raw)
}

function experienceYears(athlete) {
  const years = athlete?.experience?.years ?? athlete?.experience
  if (years == null || years === '') return null
  const parsed = Number(years)
  return Number.isFinite(parsed) ? parsed : null
}

function playerName(athlete) {
  return athlete?.displayName || athlete?.fullName || athlete?.name || athlete?.shortName || ''
}

export function mapStarterPlayer(depthAthlete, rosterAthlete, position) {
  const merged = { ...rosterAthlete, ...depthAthlete }
  if (rosterAthlete?.jersey && !depthAthlete?.jersey) merged.jersey = rosterAthlete.jersey
  if (rosterAthlete?.experience && !depthAthlete?.experience) merged.experience = rosterAthlete.experience
  merged.injuries = [
    ...(Array.isArray(depthAthlete?.injuries) ? depthAthlete.injuries : []),
    ...(Array.isArray(rosterAthlete?.injuries) ? rosterAthlete.injuries : []),
  ]
  const fullName = playerName(merged) || playerName(depthAthlete) || playerName(rosterAthlete)
  const espnId = String(depthAthlete?.id || rosterAthlete?.id || '')
  const injuryStatus = athleteInjuryStatus(merged)
  const injured = injuryStatus !== 'healthy'
  return {
    id: espnId ? `espn-${espnId}` : fullName,
    espnId: espnId || null,
    fullName,
    name: fullName,
    position,
    jersey: jerseyNumber(merged) ?? jerseyNumber(rosterAthlete),
    injuryStatus,
    injured,
    experience: experienceYears(merged) ?? experienceYears(rosterAthlete),
  }
}

/**
 * Select real depth-chart starters. Only the first athlete in each slot
 * (QB1, RB1, WR1–3, TE1, K, and each defensive position) — never every
 * Active roster player.
 */
export function selectDepthChartStarters(depthPayload, rosterPayload) {
  const items = depthChartItems(depthPayload)
  if (!items.length) return []

  const offense = findChart(items, (positions) => Boolean(positionBlock(positions, 'qb')))
  const special = findChart(items, (positions) => Boolean(positionBlock(positions, 'pk') || positionBlock(positions, 'k')))
  const defense = findChart(items, (positions) => (
    Boolean(positionBlock(positions, 'lcb') || positionBlock(positions, 'fs') || positionBlock(positions, 'ss'))
  ))

  const rosterById = indexEspnRosterById(rosterPayload)
  const picked = [
    ...pickSlots(positionsMap(offense), OFFENSE_STARTER_SLOTS),
    ...pickSlots(positionsMap(special), SPECIAL_STARTER_SLOTS),
    ...pickSlots(positionsMap(defense), DEFENSE_STARTER_SLOTS),
  ]

  const seen = new Set()
  const starters = []
  for (const { athlete, position } of picked) {
    const espnId = athlete?.id != null ? String(athlete.id) : ''
    const key = espnId || playerName(athlete)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const rosterAthlete = espnId ? rosterById.get(espnId) : null
    const player = mapStarterPlayer(athlete, rosterAthlete, position)
    if (!player.fullName) continue
    starters.push(player)
  }
  return starters
}

export async function fetchEspnJson(url, {
  fetchImpl = fetch,
  timeoutMs = ESPN_STARTERS_TIMEOUT_MS,
  headers = { 'User-Agent': ESPN_STARTERS_USER_AGENT },
  revalidateSeconds = ESPN_STARTERS_REVALIDATE_SECONDS,
} = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      headers,
      signal: controller.signal,
      next: { revalidate: revalidateSeconds },
    })
    if (!response?.ok) return null
    return await response.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function unavailableResult(reason = 'espn_unavailable') {
  return { ok: false, starters: [], unavailable: true, reason }
}

export async function fetchLiveTeamStarterPayloads(espnTeamId, options = {}) {
  const rosterUrl = espnNflRosterUrl(espnTeamId)
  const depthUrl = espnNflDepthChartUrl(espnTeamId)
  const [roster, depth] = await Promise.all([
    fetchEspnJson(rosterUrl, options),
    fetchEspnJson(depthUrl, options),
  ])
  return { roster, depth }
}

export async function getLiveTeamStarters(team, options = {}) {
  const espnTeamId = mapNflTeamToEspnId(team)
  if (!espnTeamId) return unavailableResult('unmapped_team')

  const cache = options.cache || defaultCache
  const cacheKey = `nfl:starters:${espnTeamId}`
  const now = nowMs(options.nowImpl)
  const cached = cacheGet(cache, cacheKey, now)
  if (cached) return cached

  const { roster, depth } = await fetchLiveTeamStarterPayloads(espnTeamId, options)
  const starters = selectDepthChartStarters(depth, roster)
  const hasQb = starters.some((player) => String(player.position).toUpperCase().startsWith('QB'))
  const result = (!depth || !starters.length || !hasQb)
    ? unavailableResult(!depth ? 'depthchart_unavailable' : 'no_starters')
    : { ok: true, starters, unavailable: false, reason: null }

  const ttl = result.ok
    ? (options.ttlMs ?? ESPN_STARTERS_TTL_MS)
    : (options.failureTtlMs ?? ESPN_STARTERS_FAILURE_TTL_MS)
  cacheSet(cache, cacheKey, result, now, ttl)
  return result
}

export async function buildNflGameStarters(game, options = {}) {
  if (!game) return null
  const homeTeam = game.home || { id: game.homeId }
  const awayTeam = game.away || { id: game.awayId }
  const [away, home] = await Promise.all([
    getLiveTeamStarters(awayTeam, options),
    getLiveTeamStarters(homeTeam, options),
  ])
  const awayUnavailable = !away.ok
  const homeUnavailable = !home.ok
  return {
    unavailable: awayUnavailable || homeUnavailable,
    home: {
      team: game.home || homeTeam,
      starters: home.ok ? home.starters : [],
      unavailable: homeUnavailable,
    },
    away: {
      team: game.away || awayTeam,
      starters: away.ok ? away.starters : [],
      unavailable: awayUnavailable,
    },
  }
}

export default {
  getLiveTeamStarters,
  buildNflGameStarters,
  selectDepthChartStarters,
  mapNflTeamToEspnId,
}
