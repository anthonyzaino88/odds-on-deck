import { isSupabaseAdminConfigured } from '../lib/supabase.js'
import { listSitemapGames } from '../lib/public-games.js'

const SITE_URL = 'https://oddsondeck.com'
const GLOSSARY_SLUGS = [
  'edge',
  'implied-probability',
  'vig',
  'quality-score',
  'line-shopping',
  'win-probability',
]

export const revalidate = 300

export default async function sitemap() {
  const staticPages = [
    { url: SITE_URL, lastModified: new Date(), changeFrequency: 'daily', priority: 1.0 },
    { url: `${SITE_URL}/games`, lastModified: new Date(), changeFrequency: 'hourly', priority: 0.9 },
    { url: `${SITE_URL}/mlb`, lastModified: new Date(), changeFrequency: 'daily', priority: 0.9 },
    { url: `${SITE_URL}/nfl`, lastModified: new Date(), changeFrequency: 'daily', priority: 0.9 },
    { url: `${SITE_URL}/nhl`, lastModified: new Date(), changeFrequency: 'daily', priority: 0.9 },
    { url: `${SITE_URL}/picks`, lastModified: new Date(), changeFrequency: 'daily', priority: 0.9 },
    { url: `${SITE_URL}/props`, lastModified: new Date(), changeFrequency: 'daily', priority: 0.9 },
    { url: `${SITE_URL}/parlays`, lastModified: new Date(), changeFrequency: 'daily', priority: 0.8 },
    { url: `${SITE_URL}/validation`, lastModified: new Date(), changeFrequency: 'daily', priority: 0.7 },
    { url: `${SITE_URL}/glossary`, lastModified: new Date(), changeFrequency: 'weekly', priority: 0.6 },
    ...GLOSSARY_SLUGS.map((slug) => ({
      url: `${SITE_URL}/glossary/${slug}`,
      lastModified: new Date(),
      changeFrequency: 'weekly',
      priority: 0.6,
    })),
    { url: `${SITE_URL}/privacy`, lastModified: new Date(), changeFrequency: 'yearly', priority: 0.3 },
    { url: `${SITE_URL}/terms`, lastModified: new Date(), changeFrequency: 'yearly', priority: 0.3 },
  ]

  let gamePages = []
  try {
    if (!isSupabaseAdminConfigured()) {
      return [...staticPages]
    }
    const games = await listSitemapGames()
    const now = new Date()
    const todayStr = now.toISOString().split('T')[0]
    const isFinal = (status) => String(status || '').toLowerCase() === 'final'

    gamePages = (games || []).map((game) => {
      const gameDate = new Date(game.date)
      const isToday = !Number.isNaN(gameDate.getTime()) && gameDate.toISOString().split('T')[0] === todayStr
      const final = isFinal(game.status)
      return {
        url: `${SITE_URL}/game/${game.id}`,
        lastModified: Number.isNaN(gameDate.getTime()) ? now : gameDate,
        changeFrequency: isToday && !final ? 'hourly' : final ? 'weekly' : 'daily',
        priority: isToday ? 0.7 : final ? 0.3 : 0.5,
      }
    })
  } catch {
    // Supabase unavailable at build time — static pages only
  }

  return [...staticPages, ...gamePages]
}
