const { notifyPublicCacheRefresh } = require('../../lib/notify-public-cache.js')
const { publicCacheHeaders, PUBLIC_CACHE_TAG, VERCEL_CACHE_TAG_HEADER } = require('../../lib/public-cache.js')

describe('notifyPublicCacheRefresh', () => {
  test('skips when nothing public changed', async () => {
    const fetchImpl = jest.fn()
    const result = await notifyPublicCacheRefresh({
      changed: false,
      fetchImpl,
      env: { NODE_ENV: 'production', REVALIDATE_SECRET: 'secret' },
    })
    expect(result).toEqual({ ok: true, skipped: true, reason: 'unchanged' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  test('skips without throwing when the secret is missing', async () => {
    const fetchImpl = jest.fn()
    const warn = jest.fn()
    const result = await notifyPublicCacheRefresh({
      fetchImpl,
      env: { NODE_ENV: 'production' },
      log: { warn, log: jest.fn() },
    })
    expect(result.skipped).toBe(true)
    expect(result.reason).toBe('no-secret')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
  })

  test('does not throw when the POST fails', async () => {
    const fetchImpl = jest.fn(() => Promise.reject(new Error('network down')))
    const warn = jest.fn()
    const result = await notifyPublicCacheRefresh({
      fetchImpl,
      env: { NODE_ENV: 'production', REVALIDATE_SECRET: 'secret', REVALIDATE_ALLOW_TEST: '1' },
      log: { warn, log: jest.fn() },
    })
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/network down/)
    expect(warn).toHaveBeenCalled()
  })

  test('POSTs Bearer auth to /api/revalidate and never logs the secret', async () => {
    const fetchImpl = jest.fn(() => Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ success: true, revalidated: { tags: ['public-data'] } }),
    }))
    const log = jest.fn()
    const warn = jest.fn()
    const result = await notifyPublicCacheRefresh({
      reason: 'fetch-live-odds',
      fetchImpl,
      env: {
        NODE_ENV: 'production',
        REVALIDATE_SECRET: 'super-secret-value',
        SITE_URL: 'https://oddsondeck.com',
      },
      log: { log, warn },
    })
    expect(result.ok).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('https://oddsondeck.com/api/revalidate')
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('manual')
    expect(init.headers.Authorization).toBe('Bearer super-secret-value')
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/super-secret-value/)
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/super-secret-value/)
  })

  test('does not treat a 200 HTML page as a successful refresh', async () => {
    const fetchImpl = jest.fn(() => Promise.resolve({
      ok: true,
      status: 200,
      json: async () => { throw new Error('not json') },
    }))
    const warn = jest.fn()
    const result = await notifyPublicCacheRefresh({
      fetchImpl,
      env: { NODE_ENV: 'production', REVALIDATE_SECRET: 'secret' },
      log: { warn, log: jest.fn() },
    })
    expect(result.ok).toBe(false)
    expect(result.status).toBe(200)
    expect(warn).toHaveBeenCalled()
  })
})

describe('public GET API cache tags', () => {
  test('publicCacheHeaders tags CDN responses for revalidateTag', () => {
    expect(publicCacheHeaders()).toEqual({
      'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
      [VERCEL_CACHE_TAG_HEADER]: PUBLIC_CACHE_TAG,
    })
  })
})
