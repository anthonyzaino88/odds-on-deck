import { timingSafeEqual } from 'crypto'
import { revalidatePath, revalidateTag } from 'next/cache'
import { NextResponse } from 'next/server'
import {
  PUBLIC_CACHE_TAG,
  PUBLIC_REVALIDATE_PATHS,
  isSafeGameId,
  isSafeRevalidatePath,
} from '../../../lib/public-cache.js'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

function configuredSecret() {
  return String(process.env.REVALIDATE_SECRET || '').trim()
}

function providedSecret(request, body) {
  const header = request.headers.get('x-revalidate-secret')
    || request.headers.get('authorization')
  if (header) {
    const raw = header.trim()
    if (raw.toLowerCase().startsWith('bearer ')) return raw.slice(7).trim()
    return raw
  }
  if (body && typeof body.secret === 'string') return body.secret.trim()
  return ''
}

function secretsMatch(expected, given) {
  if (!expected || !given) return false
  const left = Buffer.from(expected)
  const right = Buffer.from(given)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function unique(values) {
  return [...new Set(values.filter(Boolean))]
}

export async function POST(request) {
  const expected = configuredSecret()
  if (!expected) {
    return NextResponse.json(
      { success: false, error: 'REVALIDATE_SECRET is not configured' },
      { status: 503 },
    )
  }

  let body = {}
  try {
    body = await request.json()
  } catch {
    body = {}
  }

  if (!secretsMatch(expected, providedSecret(request, body))) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
  }

  const scope = body.scope === 'paths' ? 'paths' : 'all'
  const tags = unique(Array.isArray(body.tags) ? body.tags.map(String) : [])
  const paths = unique(Array.isArray(body.paths) ? body.paths.map(String) : [])
    .filter(isSafeRevalidatePath)
  const games = unique(Array.isArray(body.games) ? body.games.map(String) : [])
    .filter(isSafeGameId)

  // Always drop the shared tag first. On Next 14.2 this deletes Data Cache
  // fetches AND CDN entries that sent Vercel-Cache-Tag: public-data (the
  // public GET APIs). revalidatePath alone would miss those API responses
  // and could rebuild ISR HTML from still-warm fetches.
  const tagsToRun = unique([PUBLIC_CACHE_TAG, ...tags])
  const pathsToRun = unique([
    ...(scope === 'all' ? PUBLIC_REVALIDATE_PATHS : []),
    ...paths,
    ...games.map((id) => `/game/${id}`),
  ]).filter(isSafeRevalidatePath)

  for (const tag of tagsToRun) revalidateTag(tag)
  for (const path of pathsToRun) revalidatePath(path)
  if (scope === 'all' || games.length > 0) {
    revalidatePath('/game/[id]', 'page')
  }

  return NextResponse.json({
    success: true,
    revalidated: {
      tags: tagsToRun,
      paths: pathsToRun,
      gameLayout: scope === 'all' || games.length > 0,
    },
  })
}
