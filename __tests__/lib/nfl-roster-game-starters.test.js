const from = jest.fn()

jest.mock('../../lib/supabase-admin.js', () => ({
  isSupabaseAdminConfigured: () => true,
  supabaseAdmin: {
    from: (...args) => from(...args),
  },
}))

import { getGameStarters, getTeamStarters } from '../../lib/nfl-roster.js'
import { nygDepthChartFixture, nygRosterFixture } from '../fixtures/espn-nfl-nyg-starters.fixture.js'
import { indDepthChartFixture, indRosterFixture } from '../fixtures/espn-nfl-ind-starters.fixture.js'

const GAME = {
  id: 'NYG_at_IND_2026-11-29',
  homeId: 'NFL_11',
  awayId: 'NFL_19',
  home: { id: 'NFL_11', abbr: 'IND', name: 'Indianapolis Colts' },
  away: { id: 'NFL_19', abbr: 'NYG', name: 'New York Giants' },
}

function jsonResponse(payload, ok = true) {
  return { ok, json: async () => payload }
}

function gameChain(result) {
  const chain = {}
  const passthrough = () => chain
  chain.select = jest.fn(passthrough)
  chain.eq = jest.fn(passthrough)
  chain.single = jest.fn(async () => result)
  return chain
}

describe('getGameStarters live ESPN path', () => {
  beforeEach(() => {
    from.mockReset()
  })

  test('loads Game only — never NFLRosterEntry — and returns McCarthy as NYG QB1', async () => {
    from.mockImplementation((table) => {
      expect(table).toBe('Game')
      return gameChain({ data: GAME, error: null })
    })
    const fetchImpl = jest.fn(async (url) => {
      const href = String(url)
      if (href.includes('/teams/19/roster')) return jsonResponse(nygRosterFixture())
      if (href.includes('/teams/19/depthcharts')) return jsonResponse(nygDepthChartFixture())
      if (href.includes('/teams/11/roster')) return jsonResponse(indRosterFixture())
      if (href.includes('/teams/11/depthcharts')) return jsonResponse(indDepthChartFixture())
      return jsonResponse(null, false)
    })

    const result = await getGameStarters(GAME.id, { fetchImpl, cache: new Map(), timeoutMs: 50 })
    expect(from.mock.calls.map((call) => call[0])).toEqual(['Game'])
    expect(result.away.starters.find((player) => player.position === 'QB').fullName).toBe('J.J. McCarthy')
    expect(result.home.starters.find((player) => player.position === 'QB').fullName).toBe('Anthony Richardson Sr.')
  })

  test('ESPN failure is unavailable and still does not read NFLRosterEntry', async () => {
    from.mockImplementation((table) => {
      if (table === 'NFLRosterEntry') {
        throw new Error('stale NFLRosterEntry snapshot must not be read')
      }
      return gameChain({ data: GAME, error: null })
    })

    const result = await getGameStarters(GAME.id, {
      fetchImpl: jest.fn(async () => jsonResponse(null, false)),
      cache: new Map(),
      timeoutMs: 50,
    })
    expect(result.unavailable).toBe(true)
    expect(result.away.starters).toEqual([])
    expect(from.mock.calls.map((call) => call[0])).toEqual(['Game'])
  })

  test('getTeamStarters ignores season 2025 and uses live ESPN', async () => {
    const fetchImpl = jest.fn(async (url) => {
      if (String(url).includes('/teams/19/roster')) return jsonResponse(nygRosterFixture())
      if (String(url).includes('/teams/19/depthcharts')) return jsonResponse(nygDepthChartFixture())
      return jsonResponse(null, false)
    })
    const starters = await getTeamStarters('NFL_19', '2025', {
      fetchImpl,
      cache: new Map(),
      timeoutMs: 50,
    })
    expect(from).not.toHaveBeenCalled()
    expect(starters[0].position).toBe('QB')
    expect(starters[0].fullName).toBe('J.J. McCarthy')
    expect(starters.filter((player) => player.position === 'QB')).toHaveLength(1)
  })
})
