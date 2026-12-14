#!/usr/bin/env node
/**
 * On-demand ISR refresh. Call after the morning persist and after score updates.
 *
 *   REVALIDATE_SECRET=... node scripts/revalidate-site.js
 *   node scripts/revalidate-site.js --url https://oddsondeck.com --scope all
 *   node scripts/revalidate-site.js --path / --game NYR_at_BOS_2026-12-14
 *
 * Never prints the secret. Set REVALIDATE_SECRET in Vercel (Production + Preview)
 * and in the laptop ops env. SITE_URL defaults to https://oddsondeck.com.
 */
try {
  require('dotenv').config({ path: '.env.local' })
  require('dotenv').config()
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

async function main() {
  const secret = String(process.env.REVALIDATE_SECRET || '').trim()
  if (!secret) {
    console.error('REVALIDATE_SECRET is not set')
    process.exit(1)
  }

  const base = String(
    flagValue('--url')
      || process.env.SITE_URL
      || process.env.NEXT_PUBLIC_SITE_URL
      || 'https://oddsondeck.com',
  ).replace(/\/$/, '')

  const body = {
    scope: flagValue('--scope') || (flagValues('--path').length || flagValues('--game').length ? 'paths' : 'all'),
    paths: flagValues('--path'),
    games: flagValues('--game'),
    tags: flagValues('--tag'),
  }

  const res = await fetch(`${base}/api/revalidate`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })

  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = { raw: text.slice(0, 200) }
  }

  if (!res.ok || !json.success) {
    console.error(`revalidate failed: HTTP ${res.status}`, json.error || json.raw || json)
    process.exit(1)
  }

  console.log(`revalidate ok: ${base} tags=${(json.revalidated?.tags || []).join(',')} paths=${(json.revalidated?.paths || []).length}`)
}

main().catch((error) => {
  console.error('revalidate failed:', error.message)
  process.exit(1)
})
