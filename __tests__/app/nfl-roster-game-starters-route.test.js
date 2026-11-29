import { GET } from '../../app/api/nfl/roster/route.js'
import { getGameStarters } from '../../lib/nfl-roster.js'

jest.mock('../../lib/nfl-roster.js', () => ({
  fetchAndStoreNFLRosters: jest.fn(),
  getTeamRoster: jest.fn(),
  getGameStarters: jest.fn(),
  getTeamInjuryReport: jest.fn(),
}))

describe('GET /api/nfl/roster?action=game-starters', () => {
  beforeEach(() => {
    getGameStarters.mockReset()
  })

  test('returns live starters payload', async () => {
    getGameStarters.mockResolvedValue({
      unavailable: false,
      away: { team: { name: 'New York Giants' }, starters: [{ fullName: 'J.J. McCarthy', position: 'QB' }] },
      home: { team: { name: 'Indianapolis Colts' }, starters: [{ fullName: 'Anthony Richardson Sr.', position: 'QB' }] },
    })
    const res = await GET(new Request('http://localhost/api/nfl/roster?action=game-starters&gameId=NYG_at_IND_2026-11-29'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.unavailable).toBe(false)
    expect(body.starters.away.starters[0].fullName).toBe('J.J. McCarthy')
  })

  test('returns Lineups unavailable right now and never implies stale DB rows', async () => {
    getGameStarters.mockResolvedValue(null)
    const res = await GET(new Request('http://localhost/api/nfl/roster?action=game-starters&gameId=NYG_at_IND_2026-11-29'))
    const body = await res.json()
    expect(body.unavailable).toBe(true)
    expect(body.starters).toBeNull()
    expect(body.error).toBe('Lineups unavailable right now')
  })
})
