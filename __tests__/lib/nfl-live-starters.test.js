import { readFileSync } from 'fs'
import { join } from 'path'
import {
  athleteInjuryStatus,
  buildNflGameStarters,
  clearLiveStarterCache,
  espnNflDepthChartUrl,
  espnNflRosterUrl,
  getLiveTeamStarters,
  LINEUPS_UNAVAILABLE_MESSAGE,
  mapNflTeamToEspnId,
  normalizeEspnInjuryStatus,
  selectDepthChartStarters,
} from '../../lib/nfl-live-starters.js'
import {
  nygDepthChartFixture,
  nygRosterFixture,
} from '../fixtures/espn-nfl-nyg-starters.fixture.js'
import {
  indDepthChartFixture,
  indRosterFixture,
} from '../fixtures/espn-nfl-ind-starters.fixture.js'

const NYG_IND = {
  id: 'NYG_at_IND_2026-11-29',
  sport: 'nfl',
  homeId: 'NFL_11',
  awayId: 'NFL_19',
  home: { id: 'NFL_11', abbr: 'IND', name: 'Indianapolis Colts' },
  away: { id: 'NFL_19', abbr: 'NYG', name: 'New York Giants' },
}

function jsonResponse(payload, ok = true) {
  return {
    ok,
    json: async () => payload,
  }
}

function fixtureFetchImpl() {
  return jest.fn(async (url) => {
    const href = String(url)
    if (href.includes('/teams/19/roster')) return jsonResponse(nygRosterFixture())
    if (href.includes('/teams/19/depthcharts')) return jsonResponse(nygDepthChartFixture())
    if (href.includes('/teams/11/roster')) return jsonResponse(indRosterFixture())
    if (href.includes('/teams/11/depthcharts')) return jsonResponse(indDepthChartFixture())
    return jsonResponse(null, false)
  })
}

describe('team-id mapping', () => {
  test('maps NFL_19 / NYG / IND to ESPN team ids', () => {
    expect(mapNflTeamToEspnId({ id: 'NFL_19', abbr: 'NYG' })).toBe('19')
    expect(mapNflTeamToEspnId('NFL_19')).toBe('19')
    expect(mapNflTeamToEspnId({ abbr: 'NYG' })).toBe('19')
    expect(mapNflTeamToEspnId({ abbr: 'WSH' })).toBe('28')
    expect(mapNflTeamToEspnId({ id: 'NFL_11', abbr: 'IND' })).toBe('11')
    expect(mapNflTeamToEspnId('IND')).toBe('11')
  })

  test('uses the site.api roster and depthcharts URLs', () => {
    expect(espnNflRosterUrl(19)).toBe(
      'https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/19/roster',
    )
    expect(espnNflDepthChartUrl(11)).toBe(
      'https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/11/depthcharts',
    )
  })
})

describe('depth-chart starter selection', () => {
  test('NYG QB1 is McCarthy with jersey; backups and every Active player are not starters', () => {
    const starters = selectDepthChartStarters(nygDepthChartFixture(), nygRosterFixture())
    const names = starters.map((player) => player.fullName)
    const qb = starters.find((player) => player.position === 'QB')

    expect(qb).toMatchObject({
      fullName: 'J.J. McCarthy',
      position: 'QB',
      jersey: 9,
      injuryStatus: 'healthy',
      injured: false,
    })
    expect(starters.filter((player) => player.position === 'QB')).toHaveLength(1)
    expect(names).not.toContain('Jameis Winston')
    expect(names).not.toContain('Jaxson Dart')
    expect(names).not.toContain('Russell Wilson')
    expect(names).not.toContain('Jalin Hyatt')
    expect(starters.find((player) => player.position === 'RB').fullName).toBe('Cam Skattebo')
    expect(starters.find((player) => player.position === 'WR1').fullName).toBe('Malik Nabers')
    expect(starters.find((player) => player.position === 'WR2').fullName).toBe('Malachi Fields')
    expect(starters.find((player) => player.position === 'WR3').fullName).toBe('Darnell Mooney')
    expect(starters.find((player) => player.position === 'TE').fullName).toBe('Isaiah Likely')
    expect(starters.find((player) => player.position === 'K').fullName).toBe('Graham Gano')
    expect(starters.find((player) => player.position === 'LDE').fullName).toBe('Shelby Harris')
  })

  test('IND QB1 is Anthony Richardson Sr.', () => {
    const starters = selectDepthChartStarters(indDepthChartFixture(), indRosterFixture())
    expect(starters.find((player) => player.position === 'QB')).toMatchObject({
      fullName: 'Anthony Richardson Sr.',
      jersey: 5,
    })
    expect(starters.map((player) => player.fullName)).not.toContain('Riley Leonard')
  })
})

describe('injury flagging', () => {
  test('normalizes IR / Out / Questionable from ESPN injury objects', () => {
    expect(normalizeEspnInjuryStatus('Injured Reserve')).toBe('ir')
    expect(normalizeEspnInjuryStatus({ abbreviation: 'IR', name: 'Injured Reserve' })).toBe('ir')
    expect(normalizeEspnInjuryStatus({ status: 'Out', type: { abbreviation: 'O' } })).toBe('out')
    expect(normalizeEspnInjuryStatus('Questionable')).toBe('questionable')
    expect(normalizeEspnInjuryStatus({ name: 'Active' })).toBe('healthy')
  })

  test('marks the depth-chart starter injured without dropping them', () => {
    const harris = nygDepthChartFixture().depthchart[0].positions.lde.athletes[0]
    expect(athleteInjuryStatus(harris)).toBe('out')

    const starters = selectDepthChartStarters(nygDepthChartFixture(), nygRosterFixture())
    const lde = starters.find((player) => player.position === 'LDE')
    expect(lde).toMatchObject({
      fullName: 'Shelby Harris',
      injuryStatus: 'out',
      injured: true,
      jersey: 93,
    })
    expect(starters.find((player) => player.fullName === 'Jaxson Dart')).toBeUndefined()
  })
})

describe('cache behavior', () => {
  test('reuses per-team payloads inside the TTL and refetches after expiry', async () => {
    const fetchImpl = fixtureFetchImpl()
    const cache = new Map()
    let now = 1_000_000
    const options = {
      fetchImpl,
      cache,
      nowImpl: () => now,
      ttlMs: 1_000,
      timeoutMs: 50,
    }

    const first = await getLiveTeamStarters({ id: 'NFL_19' }, options)
    const second = await getLiveTeamStarters({ id: 'NFL_19' }, options)
    expect(first.ok).toBe(true)
    expect(second.starters.find((player) => player.position === 'QB').fullName).toBe('J.J. McCarthy')
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    now = 1_000_000 + 1_001
    const third = await getLiveTeamStarters({ id: 'NFL_19' }, options)
    expect(third.ok).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  test('ESPN fetches use no-store so an empty 200 is not pinned in Next Data Cache', async () => {
    const fetchImpl = fixtureFetchImpl()
    await getLiveTeamStarters({ id: 'NFL_19' }, {
      fetchImpl,
      cache: new Map(),
      timeoutMs: 50,
      nowImpl: () => 1,
    })
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(0)
    for (const [, opts] of fetchImpl.mock.calls) {
      expect(opts.cache).toBe('no-store')
      expect(opts.next).toBeUndefined()
    }
  })

  test('empty ESPN 200 is retried after the short failure TTL', async () => {
    let now = 10_000
    const fetchImpl = jest.fn(async () => jsonResponse({ depthchart: [] }))
    const cache = new Map()
    const options = {
      fetchImpl,
      cache,
      timeoutMs: 50,
      failureTtlMs: 1_000,
      nowImpl: () => now,
    }
    const first = await getLiveTeamStarters({ id: 'NFL_19' }, options)
    expect(first.ok).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    now = 10_500
    await getLiveTeamStarters({ id: 'NFL_19' }, options)
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    now = 11_001
    const third = await getLiveTeamStarters({ id: 'NFL_19' }, options)
    expect(third.ok).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  test('does not share NYG cache with IND', async () => {
    const fetchImpl = fixtureFetchImpl()
    const cache = new Map()
    const options = { fetchImpl, cache, timeoutMs: 50, nowImpl: () => 1 }
    await getLiveTeamStarters({ id: 'NFL_19' }, options)
    await getLiveTeamStarters({ id: 'NFL_11' }, options)
    expect(fetchImpl).toHaveBeenCalledTimes(4)
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('/teams/19/'))).toBe(true)
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('/teams/11/'))).toBe(true)
  })
})

describe('unavailable fallback — never stale NFLRosterEntry rows', () => {
  const liveSrc = readFileSync(join(process.cwd(), 'lib/nfl-live-starters.js'), 'utf8')
  const rosterSrc = readFileSync(join(process.cwd(), 'lib/nfl-roster.js'), 'utf8')

  test('live starter module does not query NFLRosterEntry or hardcode season 2025', () => {
    expect(liveSrc).not.toMatch(/from\(['"]NFLRosterEntry['"]\)/)
    expect(liveSrc).not.toMatch(/season\s*=\s*['"]2025['"]/)
    expect(liveSrc).not.toMatch(/supabase/)
  })

  test('getGameStarters / getTeamStarters no longer query NFLRosterEntry', () => {
    const start = rosterSrc.indexOf('export async function getGameStarters')
    const end = rosterSrc.indexOf('export async function updatePlayerInjuryStatus')
    const gameStartersFn = rosterSrc.slice(start, end)
    expect(gameStartersFn).not.toMatch(/from\(['"]NFLRosterEntry['"]\)/)
    expect(gameStartersFn).not.toMatch(/season\s*=\s*['"]2025['"]/)
    expect(gameStartersFn).toMatch(/buildNflGameStarters/)
    expect(gameStartersFn).toMatch(/getLiveTeamStarters/)
  })

  test('ESPN timeout or empty depth chart returns unavailable, not roster dump', async () => {
    const cache = new Map()
    const hanging = jest.fn(async (_url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
    }))

    const timedOut = await getLiveTeamStarters({ id: 'NFL_19' }, {
      fetchImpl: hanging,
      cache,
      timeoutMs: 20,
      failureTtlMs: 1_000,
      nowImpl: () => 5,
    })
    expect(timedOut).toMatchObject({ ok: false, unavailable: true, starters: [] })
    expect(timedOut.starters).toEqual([])

    const empty = await getLiveTeamStarters({ id: 'NFL_11' }, {
      fetchImpl: jest.fn(async (url) => {
        if (String(url).includes('depthcharts')) return jsonResponse({ depthchart: [] })
        return jsonResponse(indRosterFixture())
      }),
      cache: new Map(),
      timeoutMs: 50,
    })
    expect(empty.ok).toBe(false)
    expect(empty.unavailable).toBe(true)
    expect(empty.starters).toEqual([])
  })

  test('game starters for NYG at IND use live ESPN and surface per-team unavailable', async () => {
    const fetchImpl = fixtureFetchImpl()
    const result = await buildNflGameStarters(NYG_IND, {
      fetchImpl,
      cache: new Map(),
      timeoutMs: 50,
    })
    expect(result.unavailable).toBe(false)
    expect(result.away.team.name).toBe('New York Giants')
    expect(result.away.starters.find((player) => player.position === 'QB').fullName).toBe('J.J. McCarthy')
    expect(result.home.starters.find((player) => player.position === 'QB').fullName).toBe('Anthony Richardson Sr.')
    expect(result.away.starters.map((p) => p.fullName)).not.toEqual(
      expect.arrayContaining(['Russell Wilson', 'Jaxson Dart', 'Jameis Winston']),
    )

    const failed = await buildNflGameStarters(NYG_IND, {
      fetchImpl: jest.fn(async () => jsonResponse(null, false)),
      cache: new Map(),
      timeoutMs: 50,
    })
    expect(failed.unavailable).toBe(true)
    expect(failed.away.unavailable).toBe(true)
    expect(failed.home.unavailable).toBe(true)
    expect(failed.away.starters).toEqual([])
    expect(failed.home.starters).toEqual([])
    expect(LINEUPS_UNAVAILABLE_MESSAGE).toBe('Lineups unavailable right now')
  })
})

afterEach(() => {
  clearLiveStarterCache()
})
