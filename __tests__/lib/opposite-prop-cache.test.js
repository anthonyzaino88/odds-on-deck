jest.mock('../../lib/supabase-admin.js', () => ({
  isSupabaseAdminConfigured: () => true,
  supabaseAdmin: { from: () => ({}) },
}))

import {
  attachOppositeQuotesToProp,
  isFreshOppositeCacheRow,
} from '../../lib/validation.js'

const now = new Date('2026-12-02T15:00:00.000Z')

function overProp(overrides = {}) {
  return {
    playerName: 'Cam Smith',
    gameId: 'HOU_at_NYY_2026-07-15',
    type: 'batter_hits',
    pick: 'over',
    threshold: 0.5,
    propId: 'mlb-cam-smith-batter_hits-o0.5',
    ...overrides,
  }
}

function underRow(overrides = {}) {
  return {
    propId: 'mlb-cam-smith-batter_hits-u0.5',
    playerName: 'Cam Smith',
    gameId: 'HOU_at_NYY_2026-07-15',
    type: 'batter_hits',
    pick: 'under',
    threshold: 0.5,
    odds: -115,
    quotes: [{ book: 'FanDuel', american: -115 }],
    isStale: false,
    expiresAt: '2026-12-02T20:00:00.000Z',
    quoteUpdatedAt: '2026-12-02T14:00:00.000Z',
    ...overrides,
  }
}

describe('opposite PlayerPropCache freshness', () => {
  test('rejects stale and expired cache rows', () => {
    expect(isFreshOppositeCacheRow(underRow({ isStale: true }), now)).toBe(false)
    expect(isFreshOppositeCacheRow(underRow({ expiresAt: '2026-12-02T14:59:00.000Z' }), now)).toBe(false)
    expect(isFreshOppositeCacheRow(underRow(), now)).toBe(true)
  })

  test('does not attach a stale or expired opposite', () => {
    const stale = attachOppositeQuotesToProp(overProp(), [
      underRow({ isStale: true, quotes: [{ book: 'stale', american: 200 }] }),
    ], now)
    expect(stale.oppositeQuotes).toBeUndefined()

    const expired = attachOppositeQuotesToProp(overProp(), [
      underRow({ expiresAt: '2026-12-01T00:00:00.000Z', quotes: [{ book: 'old', american: 150 }] }),
    ], now)
    expect(expired.oppositeQuotes).toBeUndefined()
  })

  test('prefers the freshest matching opposite, not the first row', () => {
    const attached = attachOppositeQuotesToProp(overProp(), [
      underRow({
        quotes: [{ book: 'older', american: -105 }],
        quoteUpdatedAt: '2026-12-02T12:00:00.000Z',
      }),
      underRow({
        quotes: [{ book: 'newer', american: -120 }],
        quoteUpdatedAt: '2026-12-02T14:30:00.000Z',
      }),
    ], now)
    expect(attached.oppositeQuotes).toEqual([{ book: 'newer', american: -120 }])
    expect(attached.oppositeOdds).toBe(-115)
  })
})
