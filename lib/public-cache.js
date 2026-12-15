/**
 * Shared CDN / ISR / Data Cache settings for public pages.
 *
 * Keep this module free of `next/cache` so ops scripts can import it.
 * Admin/API writes stay on no-store (lib/supabase-admin.js). Public SSR
 * reads use publicCachedFetch so pages can be ISR instead of dynamic.
 *
 * Fetch tags group Data Cache entries. Route Handlers that set
 * `Vercel-Cache-Tag: public-data` can be purged with revalidateTag()
 * on Next 14.2 (no @vercel/functions). The 300s window is the fallback
 * if an on-demand refresh fails.
 */

export const PUBLIC_CACHE_TAG = 'public-data'
export const VERCEL_CACHE_TAG_HEADER = 'Vercel-Cache-Tag'

export const PUBLIC_CACHE_TAGS = Object.freeze({
  all: PUBLIC_CACHE_TAG,
  home: 'page-home',
  hubs: 'page-hubs',
  games: 'page-games',
  validation: 'page-validation',
  sitemap: 'sitemap',
})

/** Page-level ISR windows (seconds). Data changes: morning persist + hourly evening scores. */
export const PAGE_REVALIDATE_SECONDS = Object.freeze({
  home: 300,
  hub: 300,
  game: 300,
  sitemap: 300,
})

/** Fetch Data Cache window for public GET reads. Match the shortest public page ISR. */
export const PUBLIC_FETCH_REVALIDATE_SECONDS = PAGE_REVALIDATE_SECONDS.home

/** Prerender cap for /game/[id] so Hobby builds stay cheap. */
export const GAME_STATIC_PARAMS_DAYS = 3
export const GAME_STATIC_PARAMS_LIMIT = 40

/** Sitemap window: keep crawl budget off old finals. */
export const SITEMAP_GAME_DAYS = 14
export const SITEMAP_GAME_LIMIT = 200

export const PUBLIC_REVALIDATE_PATHS = Object.freeze([
  '/',
  '/mlb',
  '/nfl',
  '/nhl',
  '/games',
  '/picks',
  '/props',
  '/parlays',
  '/validation',
  '/dfs',
  '/sitemap.xml',
])

export function publicCacheControl(seconds = PUBLIC_FETCH_REVALIDATE_SECONDS) {
  return `public, s-maxage=${seconds}, stale-while-revalidate=${seconds * 2}`
}

export function publicCacheHeaders(seconds = PUBLIC_FETCH_REVALIDATE_SECONDS) {
  return {
    'Cache-Control': publicCacheControl(seconds),
    [VERCEL_CACHE_TAG_HEADER]: PUBLIC_CACHE_TAG,
  }
}

function uniqueTags(tags) {
  return [...new Set(tags.filter(Boolean))]
}

/**
 * Next 14.2 patches global fetch. A request with no cache/revalidate option
 * is stored in the Data Cache for a year. Admin reads therefore use
 * noStoreFetch. Public SSR reads use this wrapper: `next.revalidate` is
 * short, tagged, and does not opt the route into dynamic rendering.
 *
 * Non-GET methods always go no-store so a page client cannot cache writes.
 * Unknown `next` options are stripped outside Next (Node/undici).
 */
export function publicCachedFetch(input, init = {}) {
  const method = String(init.method || 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    return fetch(input, { ...init, cache: 'no-store' })
  }

  const { cache: _cache, next, ...rest } = init
  const tags = uniqueTags([PUBLIC_CACHE_TAG, ...(next?.tags || [])])
  const patched = {
    ...rest,
    next: {
      revalidate: next?.revalidate ?? PUBLIC_FETCH_REVALIDATE_SECONDS,
      tags,
    },
  }

  try {
    return fetch(input, patched)
  } catch (error) {
    if (error instanceof TypeError) {
      return fetch(input, rest)
    }
    throw error
  }
}

export function isSafeRevalidatePath(path) {
  if (typeof path !== 'string') return false
  if (!path.startsWith('/')) return false
  if (path.startsWith('//') || path.includes('://')) return false
  if (path.includes('..')) return false
  if (path.length > 200) return false
  return true
}

export function isSafeGameId(id) {
  if (typeof id !== 'string') return false
  return /^[A-Za-z0-9_.:-]{1,120}$/.test(id)
}
