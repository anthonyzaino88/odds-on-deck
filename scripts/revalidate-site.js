#!/usr/bin/env node
/**
 * On-demand ISR + CDN API refresh. Jobs call notifyPublicCacheRefresh
 * automatically after a public write. This CLI is the manual fallback.
 *
 *   REVALIDATE_SECRET=... node scripts/revalidate-site.js
 *   node scripts/revalidate-site.js --url https://oddsondeck.com --scope all
 *   node scripts/revalidate-site.js --path / --game NYR_at_BOS_2026-12-14
 *
 * Never prints the secret. Set REVALIDATE_SECRET in Vercel (Production + Preview)
 * and in the Spectre ops env. SITE_URL defaults to https://oddsondeck.com.
 */
import { config } from 'dotenv'
import { notifyPublicCacheRefresh } from '../lib/notify-public-cache.js'

try {
  config({ path: '.env.local' })
  config()
} catch {
  // dotenv is optional when the secret is already in the environment
}

const args = process.argv.slice(2)

function flagValue(name) {
  const idx = args.indexOf(name)
  if (idx === -1 || idx === args.length - 1) return null
  return args[idx + 1]
}

function flagValues(name) {
  const values = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) values.push(args[i + 1])
  }
  return values
}

notifyPublicCacheRefresh({
  changed: true,
  strict: true,
  reason: 'manual',
  url: flagValue('--url') || undefined,
  scope: flagValue('--scope') || (flagValues('--path').length || flagValues('--game').length ? 'paths' : 'all'),
  paths: flagValues('--path'),
  games: flagValues('--game'),
  tags: flagValues('--tag'),
}).then((result) => {
  const tags = (result.revalidated?.tags || []).join(',')
  const pathCount = (result.revalidated?.paths || []).length
  console.log(`revalidate ok: tags=${tags} paths=${pathCount}`)
}).catch((error) => {
  console.error('revalidate failed:', error.message)
  process.exit(1)
})
