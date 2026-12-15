/**
 * POST /api/revalidate after a Spectre job wrote public data.
 *
 * Jobs must never fail because refresh failed. Manual CLI can set
 * `strict: true` to exit 1. Never logs the secret.
 *
 * Keep this module free of `next/cache`.
 */

const DEFAULT_SITE_URL = 'https://oddsondeck.com'

function trimBase(url) {
  return String(url || '').replace(/\/$/, '')
}

function resolveSiteUrl(env = process.env, explicitUrl) {
  if (explicitUrl) return trimBase(explicitUrl)
  return trimBase(
    env.SITE_URL || env.NEXT_PUBLIC_SITE_URL || DEFAULT_SITE_URL,
  )
}

/**
 * @param {object} [opts]
 * @param {boolean} [opts.changed=true] Skip when the job wrote nothing public.
 * @param {boolean} [opts.strict=false] Throw / surface errors for the CLI.
 * @param {string} [opts.reason]
 * @param {string} [opts.url]
 * @param {string} [opts.scope]
 * @param {string[]} [opts.paths]
 * @param {string[]} [opts.games]
 * @param {string[]} [opts.tags]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {Pick<Console, 'log' | 'warn' | 'error'>} [opts.log]
 */
export async function notifyPublicCacheRefresh({
  changed = true,
  strict = false,
  reason = 'public-write',
  url,
  scope = 'all',
  paths = [],
  games = [],
  tags = [],
  fetchImpl = fetch,
  env = process.env,
  log = console,
} = {}) {
  const skip = (skipReason) => ({ ok: true, skipped: true, reason: skipReason })

  try {
    if (!changed) return skip('unchanged')

    // Jest should never POST to production if a local secret is present.
    if (env.NODE_ENV === 'test' && env.REVALIDATE_ALLOW_TEST !== '1') {
      return skip('test')
    }

    const secret = String(env.REVALIDATE_SECRET || '').trim()
    if (!secret) {
      log.warn?.('public cache refresh skipped: REVALIDATE_SECRET is not set')
      if (strict) throw new Error('REVALIDATE_SECRET is not set')
      return skip('no-secret')
    }

    const base = resolveSiteUrl(env, url)
    const res = await fetchImpl(`${base}/api/revalidate`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ scope, paths, games, tags, reason }),
    })

    let json = {}
    try {
      json = await res.json()
    } catch {
      json = {}
    }

    if (!res.ok || json.success !== true) {
      const message = `public cache refresh failed: HTTP ${res.status}`
      log.warn?.(message)
      if (strict) throw new Error(message)
      return { ok: false, skipped: false, status: res.status, reason }
    }

    log.log?.(`public cache refresh ok (${reason})`)
    return { ok: true, skipped: false, status: res.status, reason, revalidated: json.revalidated }
  } catch (error) {
    if (strict) throw error
    log.warn?.(`public cache refresh failed: ${error.message}`)
    return { ok: false, skipped: false, reason, error: error.message }
  }
}
