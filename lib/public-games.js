import { isSupabaseAdminConfigured, supabase } from './supabase.js'
import {
  GAME_STATIC_PARAMS_DAYS,
  GAME_STATIC_PARAMS_LIMIT,
  SITEMAP_GAME_DAYS,
  SITEMAP_GAME_LIMIT,
} from './public-cache.js'

function daysAgoIso(days) {
  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - days)
  return cutoff.toISOString()
}

async function listRecentGames({ days, limit }) {
  if (!isSupabaseAdminConfigured()) return []

  const { data, error } = await supabase
    .from('Game')
    .select('id, date, status')
    .gte('date', daysAgoIso(days))
    .order('date', { ascending: false })
    .limit(limit)

  if (error || !data) return []
  return data
}

export async function listGameStaticParams() {
  const rows = await listRecentGames({
    days: GAME_STATIC_PARAMS_DAYS,
    limit: GAME_STATIC_PARAMS_LIMIT,
  })
  return rows.map((row) => ({ id: row.id }))
}

export async function listSitemapGames() {
  return listRecentGames({
    days: SITEMAP_GAME_DAYS,
    limit: SITEMAP_GAME_LIMIT,
  })
}
