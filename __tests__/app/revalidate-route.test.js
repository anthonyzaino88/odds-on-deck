jest.mock('next/cache', () => ({
  revalidatePath: jest.fn(),
  revalidateTag: jest.fn(),
}))

describe('POST /api/revalidate', () => {
  const originalSecret = process.env.REVALIDATE_SECRET
  let revalidatePath
  let revalidateTag
  let POST

  beforeEach(() => {
    jest.resetModules()
    process.env.REVALIDATE_SECRET = originalSecret
    ;({ revalidatePath, revalidateTag } = require('next/cache'))
    revalidatePath.mockClear()
    revalidateTag.mockClear()
    ;({ POST } = require('../../app/api/revalidate/route.js'))
  })

  afterEach(() => {
    if (originalSecret == null) delete process.env.REVALIDATE_SECRET
    else process.env.REVALIDATE_SECRET = originalSecret
  })

  async function post(body, headers = {}) {
    return POST(new Request('http://localhost/api/revalidate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }))
  }

  test('returns 503 when REVALIDATE_SECRET is missing', async () => {
    delete process.env.REVALIDATE_SECRET
    const res = await post({ scope: 'all' }, { authorization: 'Bearer x' })
    expect(res.status).toBe(503)
    expect(revalidateTag).not.toHaveBeenCalled()
  })

  test('returns 503 when REVALIDATE_SECRET is blank', async () => {
    process.env.REVALIDATE_SECRET = '   '
    const res = await post({ scope: 'all' }, { authorization: 'Bearer x' })
    expect(res.status).toBe(503)
    expect(revalidateTag).not.toHaveBeenCalled()
  })

  test('rejects a missing token', async () => {
    process.env.REVALIDATE_SECRET = 'correct-secret'
    const res = await post({ scope: 'all' })
    expect(res.status).toBe(401)
    expect(revalidateTag).not.toHaveBeenCalled()
  })

  test('rejects a wrong bearer token', async () => {
    process.env.REVALIDATE_SECRET = 'correct-secret'
    const res = await post({ scope: 'all' }, { authorization: 'Bearer wrong-secret' })
    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.success).toBe(false)
    expect(JSON.stringify(body)).not.toMatch(/correct-secret/)
    expect(revalidateTag).not.toHaveBeenCalled()
  })

  test('revalidates the public tag and top paths for scope=all', async () => {
    process.env.REVALIDATE_SECRET = 'correct-secret'
    const res = await post({ scope: 'all' }, { authorization: 'Bearer correct-secret' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.success).toBe(true)
    expect(body.revalidated.tags).toContain('public-data')
    expect(body.revalidated.paths).toEqual(expect.arrayContaining(['/', '/mlb', '/nfl', '/nhl']))
    expect(revalidateTag).toHaveBeenCalledWith('public-data')
    expect(revalidatePath).toHaveBeenCalledWith('/')
    expect(revalidatePath).toHaveBeenCalledWith('/game/[id]', 'page')
  })

  test('path-scoped revalidate still drops the public Data Cache tag', async () => {
    process.env.REVALIDATE_SECRET = 'correct-secret'
    const res = await post({
      scope: 'paths',
      paths: ['/mlb'],
      games: ['NYR_at_BOS_2026-12-14'],
    }, { authorization: 'Bearer correct-secret' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.revalidated.tags).toContain('public-data')
    expect(body.revalidated.paths).toEqual(expect.arrayContaining([
      '/mlb',
      '/game/NYR_at_BOS_2026-12-14',
    ]))
    expect(revalidateTag).toHaveBeenCalledWith('public-data')
    expect(revalidatePath).toHaveBeenCalledWith('/mlb')
    expect(revalidatePath).toHaveBeenCalledWith('/game/NYR_at_BOS_2026-12-14')
  })

  test('ignores unsafe paths and game ids', async () => {
    process.env.REVALIDATE_SECRET = 'correct-secret'
    const res = await post({
      scope: 'paths',
      paths: ['/mlb', 'https://evil.example', '/../secret'],
      games: ['NYR_at_BOS_2026-12-14', '../etc/passwd', 'no spaces ok'],
    }, { 'x-revalidate-secret': 'correct-secret' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.revalidated.paths).toContain('/mlb')
    expect(body.revalidated.paths).toContain('/game/NYR_at_BOS_2026-12-14')
    expect(body.revalidated.paths.join(' ')).not.toMatch(/evil/)
    expect(body.revalidated.paths.join(' ')).not.toMatch(/\.\./)
  })
})
